/**
 * `session.snapshot` — the authoritative state (spec §3 "Regla de oro"):
 * workspaces → tabs → panes, plus the agents keyed by pane_id.
 *
 * Strict on the top-level shape: a snapshot that is not what the schema
 * promises is a protocol change we must surface, never an empty tree.
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, type AgentInfo, type PaneInfo, type SessionSnapshot, type TabInfo, type WorkspaceInfo } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

export async function fetchSnapshot(transport: Transport): Promise<SessionSnapshot> {
	const result: unknown = await transport.request("session.snapshot", {});
	if (!isRecord(result) || result.type !== "session_snapshot" || !isRecord(result.snapshot)) {
		throw HerdrToolsError.validation(
			"herdr session.snapshot",
			`respuesta malformada (esperado session_snapshot.snapshot): ${peek(result)}`,
		);
	}
	const s = result.snapshot;
	const lists = { workspaces: "workspaces", tabs: "tabs", panes: "panes", layouts: "layouts", agents: "agents" } as const;
	for (const key of Object.values(lists)) {
		if (!Array.isArray(s[key])) {
			throw HerdrToolsError.validation("herdr session.snapshot", `respuesta malformada (${key} no es una lista): ${peek(result)}`);
		}
	}
	if (typeof s.protocol !== "number" || typeof s.version !== "string") {
		throw HerdrToolsError.validation("herdr session.snapshot", `respuesta malformada (sin version/protocol): ${peek(result)}`);
	}
	return {
		version: s.version,
		protocol: s.protocol,
		focused_workspace_id: strOrNull(s.focused_workspace_id),
		focused_tab_id: strOrNull(s.focused_tab_id),
		focused_pane_id: strOrNull(s.focused_pane_id),
		// Element shapes are the schema's (src/herdr-types.ts); optional fields are not asserted.
		workspaces: s.workspaces as WorkspaceInfo[],
		tabs: s.tabs as TabInfo[],
		panes: s.panes as PaneInfo[],
		layouts: s.layouts as unknown[],
		agents: s.agents as AgentInfo[],
	};
}

function strOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function peek(value: unknown): string {
	return JSON.stringify(value)?.slice(0, 120) ?? String(value);
}
