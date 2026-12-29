/**
 * `pane.read` / `agent.read` — both answer the same `pane_read` shape; this is the
 * single place that turns it into a typed `PaneReadResult` — and the output wait of
 * `herdr_run` (`waitForOutput`, NUT-57), which reads through it.
 */
import { HerdrToolsError } from "../errors.ts";
import { isReadSource, isRecord, peek, type AgentStatus, type OutputMatch, type PaneReadResult, type ReadFormat, type ReadSource, type SessionSnapshot } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";

export interface WaitOutputOptions {
	match: OutputMatch;
	timeoutMs: number;
	lines: number;
}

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

function isSettled(agent: PaneAgent): agent is { status: "idle" | "done"; seq: number | undefined } {
	return agent !== "none" && agent !== "gone" && (agent.status === "idle" || agent.status === "done");
}

export interface WaitOutputOptions {
	match: OutputMatch;
	timeoutMs: number;
	lines: number;
	/** The pane's agent when the command was typed: a settle observed afterwards, with nothing matched, ends the wait. */
	baseline: PaneAgent;
	pollMs: number;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

/** How the wait ended. `text` is the pane's raw read that ended it (cleaned by the caller, once). */
export type WaitOutcome =
	| { kind: "matched"; matchedLine: string; text: string }
	| { kind: "settled"; status: "idle" | "done"; text: string }
	| { kind: "timeout"; text: string };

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
 * While the pane has an agent its state is polled too: once it has been seen unsettled since the command
 * was typed (or there was no agent then) and it is `idle` or `done` with nothing matched, the wait ends
 * there (`settled`) instead of running to the deadline. A pane without agent keeps waiting to the deadline.
 * A pane that vanishes makes the read fail with herdr's own `pane_not_found`.
 */
export async function waitForOutput(deps: WaitDeps, paneId: string, opts: WaitOutputOptions): Promise<WaitOutcome> {
	const deadline = opts.now() + opts.timeoutMs;
	const baselineSeq = opts.baseline !== "none" && opts.baseline !== "gone" ? opts.baseline.seq : undefined;
	let sawUnsettled = opts.baseline === "none";
	for (;;) {
		const agent = await deps.agentOf(paneId);
		// State first, read second: a settle seen here is followed by a history read (the agent no longer works).
		const text = await deps.read(paneId, { rawLines: rawWindowFor(opts.lines), source: "recent_unwrapped" });
		const matchedLine = matchCleanLine(text, opts.match, opts.lines);
		if (matchedLine !== null) return { kind: "matched", matchedLine, text };
		if (isSettled(agent) && sawUnsettled) return { kind: "settled", status: agent.status, text };
		if (agent !== "none" && agent !== "gone") sawUnsettled ||= !isSettled(agent) || (agent.seq !== undefined && agent.seq !== baselineSeq);
		const remaining = deadline - opts.now();
		if (remaining <= 0) return { kind: "timeout", text };
		await opts.sleep(Math.min(opts.pollMs, remaining));
	}
}

/** The first of the last `lines` clean lines that matches, without its edge whitespace (the box gutter, the padding); null when none does. */
export function matchCleanLine(raw: string, match: OutputMatch, lines: number): string | null {
	const window = lastCleanLines(raw, lines).map((line) => line.trim());
	const found = window.find((line) => (match.type === "substring" ? line.includes(match.value) : new RegExp(match.value).test(line)));
	return found ?? null;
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
