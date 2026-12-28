/**
 * `agent.*` reads and the calls that reach an agent: `agent.read` (always with a
 * `source` — the schema requires it and the live server rejects the call without it; it
 * defaults to recent_unwrapped), `agent.start`, `agent.prompt`, `agent.wait`, `agent.send_keys`.
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, peek, type AgentInfo, type AgentStatus, type EventEnvelope, type PaneReadResult, type ReadSource } from "../herdr-types.ts";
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
		throw HerdrToolsError.validation("herdr agent.list", `respuesta malformada (esperado agent_list.agents): ${peek(result)}`);
	}
	// Element shape is the schema's AgentInfo (src/herdr-types.ts); presence of optional fields is not asserted.
	return result.agents as AgentInfo[];
}

export async function getAgent(transport: Transport, target: string): Promise<AgentInfo> {
	const result: unknown = await transport.request("agent.get", { target });
	return parseAgentInfo(result, "agent.get", "agent_info");
}

export interface StartAgentOptions {
	name: string;
	kind: string;
	paneId: string;
	/** Extra argv for the agent's CLI, verbatim after the kind's binary. */
	args: string[];
	/** Sent as `timeout_ms` for compatibility only (schema: 3000..300000); the live server answers at once regardless. */
	timeoutMs: number;
}

/**
 * `agent.start {name, kind, pane_id, args, timeout_ms}` → `{agent, argv}`; the pane must be at a shell prompt.
 * Verified live: herdr answers at once with `launch_pending: true` with or without `timeout_ms`;
 * the server clears it by itself ~3 s later (`interactive_ready: true`) — poll `agent.get`.
 */
export async function startAgent(transport: Transport, opts: StartAgentOptions): Promise<AgentInfo> {
	const result: unknown = await transport.request("agent.start", {
		name: opts.name,
		kind: opts.kind,
		pane_id: opts.paneId,
		args: opts.args,
		timeout_ms: opts.timeoutMs,
	});
	if (!isRecord(result)) {
		throw HerdrToolsError.validation("herdr agent.start", `respuesta malformada (esperado agent_started.agent): ${peek(result)}`);
	}
	return parseAgentInfo(result, "agent.start", "agent_started");
}

/**
 * `agent.explain {target}` — detection state of an agent, as herdr reports it. The schema
 * types the result loosely (`{type:"agent_explain", explain:true}`); the raw object is kept
 * for diagnostics (it is only ever shown in an error).
 */
export async function explainAgent(transport: Transport, target: string): Promise<Record<string, unknown>> {
	const result: unknown = await transport.request("agent.explain", { target });
	if (!isRecord(result) || result.type !== "agent_explain") {
		throw HerdrToolsError.validation("herdr agent.explain", `respuesta malformada (esperado agent_explain): ${peek(result)}`);
	}
	return result;
}

export interface WaitAgentOptions {
	target: string;
	until: AgentStatus[];
	timeoutMs: number;
}

/**
 * `agent.wait {target, until, timeout_ms}`. The schema promises `{type:"wait_matched", event}`;
 * the live 0.9.5 server answered `{type:"agent_info", agent}` with the agent at the matched
 * state (verified). Both are accepted and normalized to the status-change event.
 * Only `herdr_ask` (#40) calls it.
 */
export async function waitAgent(transport: Transport, opts: WaitAgentOptions): Promise<EventEnvelope> {
	const result: unknown = await transport.request("agent.wait", { target: opts.target, until: opts.until, timeout_ms: opts.timeoutMs });
	if (isRecord(result) && result.type === "wait_matched" && isRecord(result.event) && typeof result.event.event === "string") {
		return { event: result.event.event, data: result.event.data };
	}
	if (isRecord(result) && result.type === "agent_info") {
		return { event: "pane_agent_status_changed", data: parseAgentInfo(result, "agent.wait", "agent_info") };
	}
	throw HerdrToolsError.validation("herdr agent.wait", `respuesta malformada (esperado wait_matched.event o agent_info.agent): ${peek(result)}`);
}

export interface PromptWait {
	until: AgentStatus[];
	timeoutMs: number;
}

export interface PromptAgentOptions {
	target: string;
	text: string;
	/**
	 * `wait` (#40): the server holds the request until the agent reaches one of `until` and answers the
	 * agent as it is THEN (verified live); the deadline first is the error `timeout`. Must travel through
	 * the slow transport (the caller decides).
	 */
	wait?: PromptWait;
}

/**
 * `agent.prompt {target, text}` — without `wait` the outcome arrives by notification.
 * A blocked agent makes herdr answer the `agent_blocked` error without sending:
 * it travels as `HerdrMethodError` for the caller to branch on.
 */
export async function promptAgent(transport: Transport, opts: PromptAgentOptions): Promise<AgentInfo> {
	const result: unknown = await transport.request("agent.prompt", {
		target: opts.target,
		text: opts.text,
		...(opts.wait ? { wait: { until: opts.wait.until, timeout_ms: opts.wait.timeoutMs } } : {}),
	});
	if (!isRecord(result)) {
		throw HerdrToolsError.validation("herdr agent.prompt", `respuesta malformada (esperado agent_prompted.agent): ${peek(result)}`);
	}
	return parseAgentInfo(result, "agent.prompt", "agent_prompted");
}

/** `agent.send_keys {target, keys: string[]}` — keys go to the agent's pane; an unknown target is `agent_not_found`, a bad key `invalid_key` (verified live). */
export async function sendAgentKeys(transport: Transport, target: string, keys: string[]): Promise<void> {
	const result: unknown = await transport.request("agent.send_keys", { target, keys });
	if (!isRecord(result) || result.type !== "ok") {
		throw HerdrToolsError.validation("herdr agent.send_keys", `respuesta malformada (esperado ok): ${peek(result)}`);
	}
}

function parseAgentInfo(result: unknown, method: string, expectedType: string): AgentInfo {
	if (!isRecord(result) || result.type !== expectedType || !isRecord(result.agent) || typeof result.agent.pane_id !== "string" || typeof result.agent.agent_status !== "string") {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (esperado ${expectedType}.agent con pane_id y agent_status): ${peek(result)}`);
	}
	// Element shape is the schema's AgentInfo (src/herdr-types.ts); presence of other optional fields is not asserted.
	return result.agent as AgentInfo;
}
