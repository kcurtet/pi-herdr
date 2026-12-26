/**
 * `pane.read` / `agent.read` — both answer the same `pane_read` shape; this is the
 * single place that turns it into a typed `PaneReadResult`.
 */
import { HerdrToolsError } from "../errors.ts";
import { isReadSource, isRecord, peek, type PaneReadResult, type ReadFormat, type ReadSource } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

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
	const read = result.read;
	if (typeof read.pane_id !== "string" || typeof read.text !== "string") {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (pane_read.read sin pane_id/text): ${peek(result)}`);
	}
	// Schema-required fields nobody reads yet (workspace_id, tab_id, format, revision,
	// truncated) default silently; pane_id and text are checked above because we rely on them.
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
