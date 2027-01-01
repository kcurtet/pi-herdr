/**
 * `herdr_run` (#37, spec §4.1): a command typed into a pane — one given, or a
 * throwaway pane split from THIS session's pane — with an optional wait for a
 * line of its output.
 *
 *   no `waitOutput`  → `pane.send_text` + `pane.send_keys ["enter"]`, fire-and-forget
 *   `waitOutput`     → … then the output wait of `client.waitForOutput` (NUT-57, `client/pane.ts`): the pane's
 *                      clean lines are polled for a match, and so is its agent's state
 *
 * How the wait can end, none of them a throw: a line matched; the pane's agent settled
 * (`idle`|`done`|`blocked`, after working since the command) with nothing matched —
 * «no match; the agent ended up <state>»; the deadline — `timedOut:true`, the command
 * WAS sent, so the answer says timeout, how long it waited and what the pane shows. Any other failure of the wait (the pane gone, herdr
 * unreachable) travels as it came, after the own pane's cleanup — except a given pane gone because its
 * agent, launched by this session, was moved (NUT-64): that one is answered `MOVED <old> <new>` with where
 * the agent is, before anything is typed or as soon as the wait finds the pane gone.
 *
 * A pane this call opened is closed when the call is over (success, timeout or a failed send or wait), unless `keep:true`; a failed
 * close is reported and the pane stays registered as this session's so `herdr_close` can retry — a pane that is already
 * gone is «was already closed», never a failure (NUT-182: the send is inside that cleanup too).
 *
 * NUT-193 (spec NUT-61): a GIVEN pane is asked the admission question of src/session/admission.ts first — this session
 * launched or opened it, or it is seated in this session's cwd; nobody else, nothing typed, and no `force`. The own
 * pane is this session's by definition: nothing is asked of it.
 */
import { basename } from "node:path";
import type { HerdrClient } from "../client/herdr.ts";
import { RUN_WAIT_DEFAULT_MS, RUN_WAIT_MAX_MS } from "../client/herdr.ts";
import { RUN_POLL_MS, paneAgentOf, type PaneAgent, type SettledStatus, type WaitOutcome } from "../client/pane.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { isRecord, type OutputMatch, type SessionSnapshot } from "../herdr-types.ts";
import { OwnedRegistry } from "../session/owned.ts";
import type { LaunchRegistry } from "../session/launches.ts";
import { describeAvailable, parseLines } from "./format.ts";
import { admitOrThrow, reachTargetOf, type ReachEnv } from "../session/admission.ts";

export const RUN_WAIT_DEFAULT_LINES = 40;

export interface RunArgs {
	command?: string;
	pane?: string;
	cwd?: string;
	waitOutput?: { match?: string; regex?: string; timeoutMs?: number; lines?: number };
	keep?: boolean;
}

export interface RunDeps {
	/** This pi's environment: `HERDR_PANE_ID` is where a throwaway pane is split from, and the caller the admission answers for (NUT-193). */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd: default `cwd` of the throwaway pane, and the admission's rule 2 for a given pane. */
	cwd: string;
	owned: OwnedRegistry;
	/** NUT-64: the agents this session launched — a given pane that no longer exists because its agent was moved is answered MOVED, with where it is (absent → «no existe» before, the wire's error mid-wait, as before). */
	launches?: Pick<LaunchRegistry, "live" | "markMoved">;
	/** NUT-193: the cache root the session files live under (the admission's rule 1 for a given pane); absent → only the cwd rule and `ownPanes` admit. */
	cacheRoot?: string;
	/** NUT-193: the panes this session created that no file holds (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
	/** Clock of the wait (default `Date.now`): tests inject one. */
	now?: () => number;
	/** The wait's pause between two polls (default a real `setTimeout`): tests advance their clock here instead. */
	sleep?: (ms: number) => Promise<void>;
	/** The wait's pause between two polls (default `RUN_POLL_MS`). */
	pollMs?: number;
}

export interface RunResult {
	paneId: string;
	/** The pane was opened by this call. */
	own: boolean;
	/** An own pane, closed at the end of the call. */
	closed: boolean;
	timedOut: boolean;
	/** The pane's agent settled (`idle`|`done`|`blocked`) with nothing matched: the wait ended there. */
	settled: SettledStatus | null;
	/** How long the wait took, by `now`. */
	waitedMs: number;
	matchedLine: string | null;
	/** Clean lines (readclean) of the pane after the wait: the `lines` requested. */
	output: string[];
	text: string;
}

interface Wait {
	match: OutputMatch;
	timeoutMs: number;
	lines: number;
}

/** herdr's error code when the pane to close no longer exists (verified live): nothing left to close. */
export const PANE_GONE_CODE = "pane_not_found";

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function planRun(args: RunArgs): { command: string; pane: string | undefined; wait: Wait | undefined; keep: boolean } {
	const command = (args.command ?? "").trim();
	if (!command) throw HerdrToolsError.validation("herdr_run command", "empty — pass the command to run");
	const pane = (args.pane ?? "").trim() || undefined;
	if (args.waitOutput !== undefined && args.waitOutput !== null && !isRecord(args.waitOutput)) {
		throw HerdrToolsError.validation("herdr_run waitOutput", "must be an object {match | regex, timeoutMs?, lines?}");
	}
	const raw = isRecord(args.waitOutput) ? args.waitOutput : undefined;
	const match = text(raw?.match);
	const regex = text(raw?.regex);
	if (raw && match !== undefined && regex !== undefined) throw HerdrToolsError.validation("herdr_run waitOutput", "exactly one of match or regex (both received)");
	if (raw && match === undefined && regex === undefined) throw HerdrToolsError.validation("herdr_run waitOutput", "exactly one of match or regex (none received)");
	const wanted: OutputMatch | undefined = match !== undefined ? { type: "substring", value: match } : regex !== undefined ? { type: "regex", value: regex } : undefined;
	// Validated here, before anything is typed: herdr would answer `invalid_regex` with the command already running.
	if (regex !== undefined) {
		try {
			void new RegExp(regex);
		} catch (err) {
			throw HerdrToolsError.validation("herdr_run waitOutput.regex", `invalid regex: ${withoutPrefix(err)}`);
		}
	}
	const timeoutMs = parseTimeout(raw?.timeoutMs);
	const lines = parseLines(raw?.lines, RUN_WAIT_DEFAULT_LINES, "herdr_run waitOutput.lines");
	// A window of 0 clean lines can never match: always a spurious timeout.
	if (lines < 1) throw HerdrToolsError.validation("herdr_run waitOutput.lines", `must be an integer ≥ 1 (received ${lines})`);
	const keep = args.keep === true;
	if (keep && pane) throw HerdrToolsError.validation("herdr_run keep", "only without pane — a given pane is never closed");
	return { command, pane, wait: wanted ? { match: wanted, timeoutMs, lines } : undefined, keep };
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function parseTimeout(value: unknown): number {
	if (value === undefined || value === null) return RUN_WAIT_DEFAULT_MS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw HerdrToolsError.validation("herdr_run waitOutput.timeoutMs", `must be an integer ≥ 0 (received ${String(value)})`);
	}
	if (value > RUN_WAIT_MAX_MS) throw HerdrToolsError.validation("herdr_run waitOutput.timeoutMs", `at most ${RUN_WAIT_MAX_MS} (received ${value})`);
	return value;
}

export async function runCommand(client: HerdrClient, args: RunArgs, deps: RunDeps): Promise<RunResult> {
	const plan = planRun(args);
	const now = deps.now ?? Date.now;
	// Spec §4: every tool fails with `no herdr` outside herdr.
	await client.ensureAvailable();

	let paneId: string;
	let own = false;
	let record: ReturnType<OwnedRegistry["add"]> | undefined;
	// A pane just split from this session's is a shell: no agent until the command starts one.
	let baseline: PaneAgent = "none";
	if (plan.pane) {
		// The orchestrator's own pane is a pi: a command typed there is a prompt to itself (keys.ts refuses it too).
		if (deps.env.HERDR_PANE_ID && plan.pane === deps.env.HERDR_PANE_ID) {
			throw HerdrToolsError.validation("herdr_run pane", `it is your own pane (${plan.pane}): it takes no commands — they would be typed inside your own pi`);
		}
		const snapshot = await client.snapshot();
		if (!snapshot.panes.some((p) => p.pane_id === plan.pane)) {
			// NUT-64: gone because its agent was moved — said so, with where it is; nothing is typed into a pane that is not there.
			const moved = movedFrom(deps.launches, snapshot, plan.pane);
			if (moved) throw HerdrToolsError.validation(`herdr_run pane "${plan.pane}"`, `${moved}; nothing was typed — use that pane id`);
			throw HerdrToolsError.validation(
				`herdr_run pane "${plan.pane}"`,
				`does not exist; ${describeAvailable(snapshot)}`,
			);
		}
		paneId = plan.pane;
		// NUT-193: who may reach whom, before anything is typed — the agent seated there, or the bare pane itself.
		const reached = reachTargetOf(snapshot, paneId);
		if (reached) {
			admitOrThrow({ env: deps.env, cwd: deps.cwd, cacheRoot: deps.cacheRoot, ownPanes: deps.ownPanes }, reached, snapshot, `herdr_run pane "${paneId}"`);
		}
		// The agent as it is BEFORE the command is typed: a settle that ends the wait must come after it (client/pane.ts).
		baseline = paneAgentOf(snapshot, paneId);
	} else {
		if (!deps.env.HERDR_PANE_ID) throw HerdrToolsError.validation("herdr_run", "HERDR_PANE_ID absent — the pane to split the own pane from is unknown");
		const cwd = (args.cwd ?? "").trim() || deps.cwd;
		const ids = await client.splitPane({ cwd, targetPaneId: deps.env.HERDR_PANE_ID, direction: "right" });
		paneId = ids.paneId;
		own = true;
		record = deps.owned.add({
			kind: "run",
			topology: "pane",
			targetId: ids.paneId,
			paneId: ids.paneId,
			tabId: ids.tabId,
			workspaceId: ids.workspaceId,
			label: `run ${basename(cwd)}`,
			cwd,
			createdAt: now(),
		});
	}

	try {
		await client.sendText(paneId, plan.command);
		await client.sendKeys(paneId, ["enter"]);
	} catch (err) {
		// NUT-182: the command did not get submitted (nothing or half of it reached the own pane) — it goes like after a failed wait, and the error says what became of it.
		if (!own) throw err;
		const kept = plan.keep ? `own pane ${paneId} is still open (keep) — the command was not submitted in it; close it with herdr_close` : undefined;
		const closedPane = kept ? { ok: false, note: kept } : await closeOwn(client, deps.owned, record);
		if (closedPane.ok) throw withNote(err, closedPane.note);
		throw withNoteNaming(err, closedPane.note);
	}

	const output: string[] = [];
	const base = { paneId, own, matchedLine: null, output };
	if (!plan.wait) {
		const text = `Ran in ${paneId}: ${plan.command} (fire-and-forget; use waitOutput if you need its output).${own ? ` Own pane ${paneId}: it stays open — close it with herdr_close.` : ""}`;
		return { ...base, closed: false, timedOut: false, settled: null, waitedMs: 0, text };
	}

	const started = now();
	let outcome: WaitOutcome;
	try {
		outcome = await client.waitForOutput(paneId, {
			match: plan.wait.match,
			timeoutMs: plan.wait.timeoutMs,
			lines: plan.wait.lines,
			baseline,
			pollMs: deps.pollMs ?? RUN_POLL_MS,
			now,
			sleep: deps.sleep ?? defaultSleep,
		});
	} catch (err) {
		// The pane is ours and the command is in it: the pane goes, the original error travels (plus the close's, if any).
		// The original error travels with its `code`; the close is a note on its message, never a second ` — `.
		const closedPane = own && !plan.keep ? await closeOwn(client, deps.owned, record) : undefined;
		if (closedPane) throw withNote(err, closedPane.note);
		// NUT-64: a given pane the wait found gone because its agent was moved — the command was typed before and keeps running there.
		if (!own && err instanceof HerdrMethodError && err.code === PANE_GONE_CODE) {
			const moved = await client.snapshot().then(
				(snapshot) => movedFrom(deps.launches, snapshot, paneId),
				() => undefined,
			);
			if (moved) throw HerdrToolsError.validation(`herdr_run pane "${paneId}"`, `${moved}; the command was typed before the move and keeps running there — wait again on that pane id`);
		}
		throw err;
	}
	const waitedMs = Math.max(0, now() - started);
	// Cleaned once, in the wait.
	const lines = outcome.lines;
	const notes: string[] = [];
	let closedPane: { ok: boolean; note: string } | undefined;
	if (own) {
		if (plan.keep) notes.push(`own pane ${paneId} kept: close it with herdr_close`);
		else notes.push((closedPane = await closeOwn(client, deps.owned, record)).note);
	}
	const what = `${plan.wait.match.type} "${plan.wait.match.value}"`;
	const head =
		outcome.kind === "matched"
			? `Ran in ${paneId}: ${plan.command}\nMatched in ${waitedMs} ms (${what}): ${outcome.matchedLine}`
			: outcome.kind === "settled"
				? `Ran in ${paneId}: ${plan.command}\nAfter ${waitedMs} ms waiting for ${what}: no match; the agent ended up ${outcome.status} — output until then:`
				: `Ran in ${paneId}: ${plan.command}\nTIMEOUT after ${waitedMs} ms waiting for ${what} — output until then (the command may still be running; for a longer wait: \`monitor\` over an agent launched with herdr_launch, not a synchronous wait):`;
	const matchedLine = outcome.kind === "matched" ? outcome.matchedLine : null;
	return {
		...base,
		closed: closedPane?.ok ?? false,
		timedOut: outcome.kind === "timeout",
		settled: outcome.kind === "settled" ? outcome.status : null,
		waitedMs,
		matchedLine,
		output: lines,
		text: [head, "", ...(lines.length > 0 ? lines : ["(no output captured)"]), ...(notes.length > 0 ? ["", ...notes.map((n) => `(${n})`)] : [])].join("\n"),
	};
}

/**
 * NUT-64: why the pane `paneId` is no longer in `snapshot` — this session's agent there was moved (`herdr_layout move`
 * renumbers it): the record, followed when the watcher has not got there yet, and the line `MOVED <old> <new>` with where
 * the agent is. `undefined` when no live record explains it: the pane is simply gone, and the caller says so as before.
 */
function movedFrom(launches: RunDeps["launches"], snapshot: SessionSnapshot, paneId: string): string | undefined {
	if (!launches) return undefined;
	const rec = launches.live().find((r) => r.paneId === paneId || r.previousPaneId === paneId);
	const now = rec && snapshot.agents.find((a) => a.name === rec.name);
	if (!rec || !now || now.pane_id === paneId) return undefined;
	if (rec.paneId === paneId) launches.markMoved(rec, { paneId: now.pane_id, tabId: now.tab_id, workspaceId: now.workspace_id });
	return `MOVED ${paneId} ${now.pane_id} — the pane was moved (herdr_layout move); the agent ${rec.name} is at ${now.pane_id}`;
}

/** The original error with a note on its `herdrMessage`; an error that is not herdr's own travels untouched. */
function withNote(err: unknown, note: string): Error {
	if (err instanceof HerdrMethodError) return new HerdrMethodError(err.method, err.code, `${err.herdrMessage}; ${note}`);
	return err as Error;
}

/** The same, and an error that is not herdr's own is wrapped with the note: for a pane that STAYS open, which the note names and must not be lost. */
function withNoteNaming(err: unknown, note: string): Error {
	return err instanceof HerdrMethodError ? withNote(err, note) : new HerdrToolsError(`${withoutPrefix(err)}; ${note}`);
}

/**
 * Closes an own run pane; the record is closed only when the pane IS closed (a failure leaves it live for
 * `herdr_close`). A pane herdr no longer knows was closed meanwhile (by hand, herdr cleaned it up): said as
 * «was already closed», the record closed — there is nothing left to retry (NUT-57).
 */
async function closeOwn(client: HerdrClient, owned: OwnedRegistry, record: ReturnType<OwnedRegistry["add"]> | undefined): Promise<{ ok: boolean; note: string }> {
	const paneId = record?.targetId ?? "";
	try {
		await client.closePane(paneId);
		if (record) owned.markClosed(record);
		return { ok: true, note: `own pane ${paneId} closed` };
	} catch (err) {
		if (err instanceof HerdrMethodError && err.code === PANE_GONE_CODE) {
			if (record) owned.markClosed(record);
			return { ok: true, note: `own pane ${paneId} was already closed` };
		}
		return { ok: false, note: `⚠ the own pane ${paneId} was NOT closed — ${withoutPrefix(err)}; it is still this session's: close it with herdr_close` };
	}
}

