/**
 * Setup of a worktree dispatch (spec §5.3, built by #38): the command that
 * installs the dependency in the fresh checkout, typed into the workspace's root
 * pane BEFORE the agent starts. Verified against herdr 0.9.5 (Fase 0, #38):
 *
 *   - the pane runs the user's interactive shell (fish here, bash/zsh elsewhere):
 *     the sentinel line is `cmd && printf … OK || printf … FAIL`, the same
 *     precedence (`(a && b) || c`) in POSIX sh, bash, zsh AND fish — `( … )`
 *     grouping is a command substitution in fish and breaks the line;
 *   - `source:"recent"` counts the typed line as output: a substring sentinel
 *     matches its own echo at once. The typed line only ever contains
 *     `__HERDR_SETUP_%s__`, never the final text, and the wait is a regex
 *     anchored to a whole line — so only what the command printed matches.
 *     What the command printed may be a sentinel of its own (`echo __HERDR_SETUP_OK__
 *     && false`): herdr answers with the FIRST line that matched, so the setup
 *     is decided on the LAST sentinel of the pane, the printf's;
 *   - `pane.wait_for_output` out of time answers the ERROR `code:"timeout"`;
 *   - a stale sentinel inside the last `lines` lines matches at once: one setup
 *     per pane, which is what a dispatch does (a fresh worktree workspace).
 *
 * The mutex is one queue per process (created once by the glue, injected into
 * every dispatch): setups run one after another, a failure never reaches the
 * next one, and the queue wait is measured with an injected clock.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";

export type SetupMode = { kind: "none" } | { kind: "auto" } | { kind: "literal"; command: string };

/**
 * Lockfile → install command. The ORDER is the priority (spec §5.3): pnpm > bun > yarn
 * > uv > npm (`package-lock.json` last: often legacy in transitioning repos). Every
 * command honours the lockfile instead of rewriting it.
 */
export const LOCKFILE_COMMANDS: readonly { readonly file: string; readonly command: string }[] = [
	{ file: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile" },
	{ file: "bun.lock", command: "bun install" },
	{ file: "bun.lockb", command: "bun install" },
	{ file: "yarn.lock", command: "yarn install --immutable" },
	{ file: "uv.lock", command: "uv sync --locked" },
	{ file: "package-lock.json", command: "npm ci" },
];

export const SETUP_NONE = "none";
export const SETUP_AUTO = "auto";
/** What an `auto` setup may look for, for the error that suggests a way out. */
const LOCKFILE_NAMES = LOCKFILE_COMMANDS.map((entry) => entry.file).filter((file, index, all) => all.indexOf(file) === index);

/**
 * Pure. Omitted / `"auto"` → detection by lockfile (only with a worktree: without one
 * there is nothing to set up and the default is none); `"none"` → no setup; any other
 * text → literal, run by the pane's shell (surrounding whitespace and a trailing `;`
 * dropped: `cmd ; && printf …` is a syntax error in every shell). Empty → error; a
 * literal without worktree → error (running it in the real directory is an effect
 * nobody asked for); one with line breaks, ending in a connector (`&`, `|`, `\`), with
 * a `;` inside or starting with `#` → error too: the pane types ONE complete line in
 * the user's interactive shell, and only its END can be certified — a `;` would let an
 * earlier simple command fail unseen (`npm ci; echo ok` is always OK) and a `#` makes
 * the whole line a comment (nothing runs: a 10-minute timeout).
 */
export function parseSetupMode(input: { setupCommand: string | undefined; worktree: boolean }): SetupMode {
	const { setupCommand, worktree } = input;
	if (setupCommand === undefined) return worktree ? { kind: "auto" } : { kind: "none" };
	const command = setupCommand.trim();
	if (command === SETUP_NONE) return { kind: "none" };
	if (command === "") {
		throw HerdrToolsError.validation("herdr_dispatch setupCommand", `vacío: usa "${SETUP_NONE}" para desactivar el setup o da un comando real`);
	}
	if (!worktree) {
		throw HerdrToolsError.validation(`herdr_dispatch setupCommand ${JSON.stringify(setupCommand)}`, "solo aplica con worktree:true (ejecutarlo en el directorio real es un efecto no pedido)");
	}
	if (command === SETUP_AUTO) return { kind: "auto" };
	if (/[\r\n]/.test(command)) {
		throw HerdrToolsError.validation("herdr_dispatch setupCommand", "una sola línea, por favor (recibido con saltos): encadena con &&");
	}
	const literal = command.replace(/(?:\s*;)+$/, "");
	const quoted = JSON.stringify(setupCommand);
	if (literal.startsWith("#")) {
		throw HerdrToolsError.validation(`herdr_dispatch setupCommand ${quoted}`, 'empieza por "#": en el shell es un comentario y nada correría (moriría en el timeout de 10 min)');
	}
	if (literal.includes(";")) {
		throw HerdrToolsError.validation(`herdr_dispatch setupCommand ${quoted}`, 'lleva ";": el sentinel solo certifica el último comando simple (npm ci; echo ok daría OK aunque npm ci fallara) — encadena con &&');
	}
	const open = literal.match(/(&&|\|\||[&|\\])$/)?.[1];
	if (open !== undefined) {
		throw HerdrToolsError.validation(`herdr_dispatch setupCommand ${quoted}`, `termina en "${open}": el comando queda incompleto y no se puede certificar su fin`);
	}
	return { kind: "literal", command: literal };
}

/** Pure (plus the filesystem): the first known lockfile by priority, or undefined. */
export function detectSetupCommand(repoRoot: string): string | undefined {
	for (const { file, command } of LOCKFILE_COMMANDS) {
		if (existsSync(join(repoRoot, file))) return command;
	}
	return undefined;
}

/**
 * The command to run for a setup mode: none → nothing; literal → itself; auto → what the
 * repo's lockfile says, or the error that suggests `"none"` or a literal (spec: nothing
 * is created in that case — the dispatch calls this before any effect).
 */
export function resolveSetupCommand(mode: SetupMode, ctx: { repoRoot: string }): string | undefined {
	if (mode.kind === "none") return undefined;
	if (mode.kind === "literal") return mode.command;
	const detected = detectSetupCommand(ctx.repoRoot);
	if (detected === undefined) {
		throw HerdrToolsError.validation(
			`herdr_dispatch setupCommand "${SETUP_AUTO}"`,
			`ningún lockfile conocido en ${ctx.repoRoot} (${LOCKFILE_NAMES.join(" | ")}): pasa setupCommand "${SETUP_NONE}" o un comando literal`,
		);
	}
	return detected;
}

/** The setup's own timeout (spec: 10 min); herdr's control commands stay at 15 s. */
export const SETUP_TIMEOUT_MS = 600_000;
/** Raw lines of the pane the wait searches and the error quotes (spec). */
export const SETUP_LINES = 40;
/** About how much of the pane's output an error carries (spec). */
export const SETUP_OUTPUT_TAIL_CHARS = 2_000;
/** A queue wait of at least this long is said in the setup note (spec: "si la cola fue ≥1 s"). */
export const QUEUE_NOTE_MIN_MS = 1_000;
/** Shorter than this reads as milliseconds in the setup note; from a minute on, in minutes. */
const ONE_SECOND_MS = 1_000;
const ONE_MINUTE_MS = 60 * ONE_SECOND_MS;

/** What the typed command prints last (spec §5.3): the shell's printf wraps it into the sentinel — never typed whole. */
const OUTCOME_OK = "OK";
const OUTCOME_FAIL = "FAIL";
const SENTINEL_FAIL = `__HERDR_SETUP_${OUTCOME_FAIL}__`;
/** The sentinel's final line, alone on its line: OK or FAIL, optional trailing whitespace. Rust regex (herdr's). */
export const SETUP_SENTINEL_RE = `^__HERDR_SETUP_(${OUTCOME_OK}|${OUTCOME_FAIL})__\\s*$`;
/** The same in JS, for the line herdr matched: a FAIL decides the setup. */
const SENTINEL_FAIL_RE = new RegExp(`^${SENTINEL_FAIL}\\s*$`);
/** herdr's error code when `pane.wait_for_output` saw no match before `timeout_ms` (verified live, #37 and #38). */
export const WAIT_TIMEOUT_CODE = "timeout";

/** The line typed into the root pane: the command, then the sentinel — portable `a && b || c`. */
export function setupCommandLine(command: string): string {
	return `${command} && printf '__HERDR_SETUP_%s__\\n' ${OUTCOME_OK} || printf '__HERDR_SETUP_%s__\\n' ${OUTCOME_FAIL}`;
}

export interface SetupTiming {
	command: string;
	/** Wall clock since the run was asked for, the queue wait included: what the orchestrator waited. */
	elapsedMs: number;
	/** How long the run waited for another setup. */
	queuedMs: number;
}

/** `Setup OK (<cmd>, <Ns>).`, with `; <Ns> esperando otro setup` inside the parenthesis when the queue wait was ≥ 1 s. */
export function setupNote(timing: SetupTiming): string {
	const duration = formatDuration(timing.elapsedMs);
	const queued = timing.queuedMs >= QUEUE_NOTE_MIN_MS ? `; ${formatDuration(timing.queuedMs)} esperando otro setup` : "";
	return `Setup OK (${timing.command}, ${duration}${queued}).`;
}

function formatDuration(ms: number): string {
	if (ms < ONE_SECOND_MS) return `${Math.max(0, Math.round(ms))} ms`;
	if (ms < ONE_MINUTE_MS) return `${(ms / ONE_SECOND_MS).toFixed(1)} s`;
	return `${(ms / ONE_MINUTE_MS).toFixed(1)} min`;
}

/**
 * A setup that did not succeed (FAIL sentinel, timeout): `herdr-tools: setup "<cmd>" — <why>; <output>`.
 * `why` (one line) and `output` (what the pane showed, labelled) travel apart: the dispatch's
 * rollback re-roots the message on `herdr_dispatch setup "<cmd>"` and says what it did with
 * the worktree between the two — the pane's output stays last.
 */
export class SetupError extends HerdrToolsError {
	readonly command: string;
	readonly why: string;
	readonly output: string;

	constructor(command: string, why: string, output = "") {
		super(`setup ${JSON.stringify(command)} — ${why}${output ? `; ${output}` : ""}`);
		this.name = "SetupError";
		this.command = command;
		this.why = why;
		this.output = output;
	}
}

/** Runs `fn` once every earlier run is over (a failed one included); `queuedMs` tells `fn` how long it waited. */
export type SetupQueue = <T>(fn: (timing: { queuedMs: number }) => Promise<T>) => Promise<T>;

/** The in-process mutex (spec §5.3): one queue, failures never propagate to the next in line. */
export function createSetupQueue(deps: { now?: () => number } = {}): SetupQueue {
	const now = deps.now ?? Date.now;
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(fn: (timing: { queuedMs: number }) => Promise<T>): Promise<T> => {
		const entered = now();
		const next = tail.then(() => fn({ queuedMs: now() - entered }));
		tail = next.catch(() => undefined);
		return next;
	};
}

export interface SetupRunner {
	/** Types the command + sentinel into `paneId`, waits for the sentinel; resolves with the timing, rejects with a §10 error. */
	run(opts: { paneId: string; command: string; timeoutMs?: number }): Promise<SetupTiming>;
}

export function createSetupRunner(deps: { client: HerdrClient; now?: () => number }): SetupRunner {
	const client = deps.client;
	const now = deps.now ?? Date.now;
	const queue = createSetupQueue({ now });
	return {
		run(opts) {
			const entered = now();
			return queue(async ({ queuedMs }) => {
				await runInPane(client, opts);
				return { command: opts.command, elapsedMs: now() - entered, queuedMs };
			});
		},
	};
}

async function runInPane(client: HerdrClient, opts: { paneId: string; command: string; timeoutMs?: number }): Promise<void> {
	const { paneId, command } = opts;
	const timeoutMs = opts.timeoutMs ?? SETUP_TIMEOUT_MS;
	await client.sendText(paneId, setupCommandLine(command));
	await client.sendKeys(paneId, ["enter"]);
	let matched;
	try {
		matched = await client.waitForOutput(paneId, { match: { type: "regex", value: SETUP_SENTINEL_RE }, timeoutMs, lines: SETUP_LINES });
	} catch (err) {
		if (err instanceof HerdrMethodError && err.code === WAIT_TIMEOUT_CODE) throw await timedOut(client, { paneId, command, timeoutMs });
		throw err;
	}
	// NEVER the line herdr matched (the first sentinel in the window: a literal that prints `__HERDR_SETUP_OK__`
	// then fails would read as OK): the LAST sentinel of the pane is the printf's, by construction.
	if (!SENTINEL_FAIL_RE.test(lastSentinelOf(matched.read.text))) return;
	throw new SetupError(command, `falló en el panel ${paneId} (${SENTINEL_FAIL})`, `salida del panel:\n${tail(matched.read.text)}`);
}

/** The last sentinel line of a pane read: the one that decides the setup — the typed line only ever has the `%s` form. */
function lastSentinelOf(text: string): string {
	const re = new RegExp(SETUP_SENTINEL_RE);
	return text.split("\n").findLast((line) => re.test(line)) ?? "";
}

async function timedOut(client: HerdrClient, ctx: { paneId: string; command: string; timeoutMs: number }): Promise<SetupError> {
	const output = await client
		.readPane(ctx.paneId, { rawLines: SETUP_LINES, source: "recent" })
		.then((read) => `última salida del panel:\n${tail(read.text)}`, (err: unknown) => `sin lectura del panel: ${withoutPrefix(err)}`)
		.catch(() => "sin lectura del panel");
	return new SetupError(ctx.command, `no terminó en ${formatDuration(ctx.timeoutMs)} (panel ${ctx.paneId})`, output);
}

/** The end of the pane's output, about `SETUP_OUTPUT_TAIL_CHARS`, cut at a line start when it can. */
function tail(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= SETUP_OUTPUT_TAIL_CHARS) return trimmed;
	const cut = trimmed.slice(trimmed.length - SETUP_OUTPUT_TAIL_CHARS);
	const nl = cut.indexOf("\n");
	return nl < 0 ? cut : cut.slice(nl + 1);
}
