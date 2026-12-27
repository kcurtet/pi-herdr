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
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { assertSetupLiteral, detectSetupCommand, formatDuration, lockfileNames, SETUP_AUTO, SETUP_LINES, SETUP_NONE, SETUP_SENTINEL_RE, SETUP_TIMEOUT_MS, setupCommandLine } from "../intents/worktree.ts";

export type SetupMode = { kind: "none" } | { kind: "auto" } | { kind: "literal"; command: string };

/**
 * Pure. Omitted / `"auto"` → detection by lockfile (only with a worktree: without one
 * there is nothing to set up and the default is none); `"none"` → no setup; any other
 * text → literal (`assertSetupLiteral`). Empty → error; a literal without worktree →
 * error (running it in the real directory is an effect nobody asked for).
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
	return { kind: "literal", command: assertSetupLiteral(setupCommand, "herdr_dispatch") };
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
			`ningún lockfile conocido en ${ctx.repoRoot} (${lockfileNames().join(" | ")}): pasa setupCommand "${SETUP_NONE}" o un comando literal`,
		);
	}
	return detected;
}

/** About how much of the pane's output an error carries (spec). */
export const SETUP_OUTPUT_TAIL_CHARS = 2_000;
/** A queue wait of at least this long is said in the setup note (spec: "si la cola fue ≥1 s"). */
export const QUEUE_NOTE_MIN_MS = 1_000;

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

const SENTINEL_FAIL = `__HERDR_SETUP_FAIL__`;
/** The same in JS, for the line herdr matched: a FAIL decides the setup. */
const SENTINEL_FAIL_RE = new RegExp(`^__HERDR_SETUP_FAIL__\\s*$`);
/** herdr's error code when `pane.wait_for_output` saw no match before `timeout_ms` (verified live, #37 and #38). */
export const WAIT_TIMEOUT_CODE = "timeout";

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
