/**
 * `pane.read` / `agent.read` — both answer the same `pane_read` shape; this is the
 * single place that turns it into a typed `PaneReadResult` — and the output wait of
 * `herdr_run` (`waitForOutput`, NUT-57), which reads through it.
 */
import { HerdrToolsError } from "../errors.ts";
import { isReadSource, isRecord, peek, type AgentStatus, type OutputMatch, type PaneReadResult, type ReadFormat, type ReadSource, type SessionSnapshot } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";

export interface PaneReadOptions {
	/** Raw terminal lines to ask herdr for (before cleaning). */
	rawLines: number;
	source?: ReadSource;
}

export async function readPane(transport: Transport, paneId: string, opts: PaneReadOptions): Promise<PaneReadResult> {
	const result: unknown = await transport.request("pane.read", {
		pane_id: paneId,
		source: opts.source ?? "recent_unwrapped",
		lines: opts.rawLines,
		strip_ansi: true,
		format: "text",
	});
	return parsePaneRead(result, "pane.read");
}

export function parsePaneRead(result: unknown, method: string): PaneReadResult {
	if (!isRecord(result) || result.type !== "pane_read" || !isRecord(result.read)) {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (esperado pane_read.read): ${peek(result)}`);
	}
	return parseRead(result.read, method);
}

/** `pane.send_text {pane_id, text}` — types literal text, no Enter (verified live). Closes/`send_*` answer `{type:"ok"}`. */
export async function sendText(transport: Transport, paneId: string, text: string): Promise<void> {
	await expectOk(transport, "pane.send_text", { pane_id: paneId, text });
}

/** `pane.send_keys {pane_id, keys: string[]}`. */
export async function sendKeys(transport: Transport, paneId: string, keys: string[]): Promise<void> {
	await expectOk(transport, "pane.send_keys", { pane_id: paneId, keys });
}

/** Pause between two polls of the output wait: low enough that a short command's line is not waited for longer than it takes. */
export const RUN_POLL_MS = 250;

/** What herdr knows of a pane's agent: no agent (a bare shell), or its status and change counter when it reports one. */
export type PaneAgent = "none" | "gone" | { status: AgentStatus; seq: number | undefined };

/** The pane's agent in a snapshot, as the wait sees it. */
export function paneAgentOf(snapshot: SessionSnapshot, paneId: string): PaneAgent {
	if (!snapshot.panes.some((p) => p.pane_id === paneId)) return "gone";
	const agent = snapshot.agents.find((a) => a.pane_id === paneId);
	if (!agent) return "none";
	return { status: agent.agent_status, seq: agent.state_change_seq };
}

/** The states in which an agent that was working is through: nothing more will print until a human or a prompt moves it. */
export type SettledStatus = Extract<AgentStatus, "idle" | "done" | "blocked">;
const SETTLED: readonly AgentStatus[] = ["idle", "done", "blocked"];

function isSettled(agent: PaneAgent): agent is { status: SettledStatus; seq: number | undefined } {
	return agent !== "none" && agent !== "gone" && SETTLED.includes(agent.status);
}

export interface WaitOutputOptions {
	match: OutputMatch;
	timeoutMs: number;
	lines: number;
	/** The pane's agent when the command was typed: the settle is judged against it (see `waitForOutput`). */
	baseline: PaneAgent;
	pollMs: number;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

/** How the wait ended. `lines` are the pane's last clean lines (cleaned here, once); `matchedLine` is one of them, as it stands. */
export type WaitOutcome =
	| { kind: "matched"; matchedLine: string; lines: string[] }
	| { kind: "settled"; status: SettledStatus; lines: string[] }
	| { kind: "timeout"; lines: string[] };

export interface WaitDeps {
	/** The pane's output as herdr serves it (the history; the visible screen while its agent works). */
	read(paneId: string, opts: PaneReadOptions): Promise<string>;
	/** The pane's agent now. */
	agentOf(paneId: string): Promise<PaneAgent>;
}

/**
 * The output wait of `herdr_run` (NUT-57): polls the pane's output and matches the last `lines` CLEAN lines
 * (the cleaning of `herdr_read`, `recent_unwrapped`) — an anchored `^…$` works on what the agent printed,
 * where herdr's own `pane.wait_for_output` matches raw screen rows (gutter, padding, wrapping) and never
 * matched one. The typed command line is output like any other.
 *
 * While the pane has an agent its state is polled too: once it has WORKED since the command was typed —
 * seen `working`, or its change counter moved from a baseline that had one — and it is `idle`, `done` or
 * `blocked` with nothing matched, the wait ends there (`settled`) instead of running to the deadline. An
 * agent never seen working never settles the wait: one the command itself started may still be booting
 * when herdr first reports it `idle`. A pane without agent keeps waiting to the deadline. A pane that
 * vanishes makes the read fail with herdr's own `pane_not_found`.
 */
export async function waitForOutput(deps: WaitDeps, paneId: string, opts: WaitOutputOptions): Promise<WaitOutcome> {
	const deadline = opts.now() + opts.timeoutMs;
	const baselineSeq = opts.baseline !== "none" && opts.baseline !== "gone" ? opts.baseline.seq : undefined;
	let sawWorking = false;
	for (;;) {
		const agent = await deps.agentOf(paneId);
		// State first, read second: a settle seen here is followed by a history read (the agent no longer works).
		const text = await deps.read(paneId, { rawLines: rawWindowFor(opts.lines), source: "recent_unwrapped" });
		const lines = lastCleanLines(text, opts.lines);
		const matchedLine = findCleanMatch(lines, opts.match);
		if (matchedLine !== null) return { kind: "matched", matchedLine, lines };
		if (isSettled(agent) && sawWorking) return { kind: "settled", status: agent.status, lines };
		if (agent !== "none" && agent !== "gone") {
			sawWorking ||= agent.status === "working" || (baselineSeq !== undefined && agent.seq !== undefined && agent.seq !== baselineSeq);
		}
		const remaining = deadline - opts.now();
		if (remaining <= 0) return { kind: "timeout", lines };
		await opts.sleep(Math.min(opts.pollMs, remaining));
	}
}

/** The first clean line that matches once its edge whitespace (the box gutter, the padding) is ignored; null when none does. */
export function findCleanMatch(lines: string[], match: OutputMatch): string | null {
	const re = match.type === "regex" ? new RegExp(match.value) : undefined;
	return lines.find((line) => (re !== undefined ? re.test(line.trim()) : line.trim().includes(match.value))) ?? null;
}

async function expectOk(transport: Transport, method: string, params: Record<string, unknown>): Promise<void> {
	const result: unknown = await transport.request(method, params);
	if (!isRecord(result) || result.type !== "ok") {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (esperado ok): ${peek(result)}`);
	}
}

function parseRead(read: Record<string, unknown>, method: string): PaneReadResult {
	if (typeof read.pane_id !== "string" || typeof read.text !== "string") {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (pane_read.read sin pane_id/text): ${peek(read)}`);
	}
	// Fields nobody reads yet (workspace_id, tab_id, format, revision, truncated) default silently; pane_id and text are checked because we rely on them.
	return {
		pane_id: read.pane_id,
		workspace_id: typeof read.workspace_id === "string" ? read.workspace_id : "",
		tab_id: typeof read.tab_id === "string" ? read.tab_id : "",
		source: isReadSource(read.source) ? read.source : "recent_unwrapped",
		format: read.format === "ansi" ? "ansi" : "text",
		text: read.text,
		revision: typeof read.revision === "number" ? read.revision : 0,
		truncated: read.truncated === true,
	};
}
