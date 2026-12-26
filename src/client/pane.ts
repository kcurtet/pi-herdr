/**
 * `pane.read` / `agent.read` — both answer the same `pane_read` shape; this is the
 * single place that turns it into a typed `PaneReadResult`.
 */
import { HerdrToolsError } from "../errors.ts";
import { isReadSource, isRecord, peek, type OutputMatch, type OutputMatched, type PaneReadResult, type ReadFormat, type ReadSource } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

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

/**
 * `pane.wait_for_output {pane_id, source:"recent", match, timeout_ms, lines, strip_ansi:true}` → `output_matched`.
 * Verified live (herdr 0.9.5): when nothing matches before `timeout_ms` the server answers the error
 * envelope `code:"timeout"` — it travels as `HerdrMethodError` for the caller to branch on. Goes through
 * a transport whose deadline outlives the wait (the control one is 15 s).
 */
export async function waitForOutput(transport: Transport, paneId: string, opts: WaitOutputOptions): Promise<OutputMatched> {
	const result: unknown = await transport.request("pane.wait_for_output", {
		pane_id: paneId,
		source: "recent",
		match: opts.match,
		timeout_ms: opts.timeoutMs,
		lines: opts.lines,
		strip_ansi: true,
	});
	if (!isRecord(result) || result.type !== "output_matched" || !isRecord(result.read) || typeof result.pane_id !== "string") {
		throw HerdrToolsError.validation("herdr pane.wait_for_output", `respuesta malformada (esperado output_matched con read): ${peek(result)}`);
	}
	return {
		type: "output_matched",
		pane_id: result.pane_id,
		revision: typeof result.revision === "number" ? result.revision : 0,
		matched_line: typeof result.matched_line === "string" ? result.matched_line : null,
		read: parseRead(result.read, "pane.wait_for_output"),
	};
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
