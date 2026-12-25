/**
 * `agent.*` reads. `agent.read` must always carry a `source` (the schema requires
 * it; the live server rejects the call without it); it defaults to recent_unwrapped.
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, type AgentInfo, type PaneReadResult, type ReadSource } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";
import { parsePaneRead } from "./pane.ts";

export interface AgentReadOptions {
	/** Raw terminal lines to ask herdr for (before cleaning). */
	rawLines: number;
	/** Defaults to recent_unwrapped (the agent's history); `visible` = its current screen. */
	source?: ReadSource;
}

export async function readAgent(transport: Transport, target: string, opts: AgentReadOptions): Promise<PaneReadResult> {
	const result: unknown = await transport.request("agent.read", {
		target,
		source: opts.source ?? "recent_unwrapped",
		lines: opts.rawLines,
		strip_ansi: true,
		format: "text",
	});
	return parsePaneRead(result, "agent.read");
}

export async function listAgents(transport: Transport): Promise<AgentInfo[]> {
	const result: unknown = await transport.request("agent.list", {});
	if (!isRecord(result) || result.type !== "agent_list" || !Array.isArray(result.agents)) {
		throw HerdrToolsError.validation("herdr agent.list", `respuesta malformada (esperado agent_list.agents): ${JSON.stringify(result)?.slice(0, 120)}`);
	}
	// Element shape is the schema's AgentInfo (src/herdr-types.ts); presence of optional fields is not asserted.
	return result.agents as AgentInfo[];
}

export async function getAgent(transport: Transport, target: string): Promise<AgentInfo> {
	const result: unknown = await transport.request("agent.get", { target });
	if (!isRecord(result) || result.type !== "agent_info" || !isRecord(result.agent)) {
		throw HerdrToolsError.validation("herdr agent.get", `respuesta malformada (esperado agent_info.agent): ${JSON.stringify(result)?.slice(0, 120)}`);
	}
	return result.agent as AgentInfo;
}
