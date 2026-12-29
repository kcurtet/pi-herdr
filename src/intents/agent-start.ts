/**
 * The steps between a created pane and a prompted agent, the ones of `herdr_launch`
 * (#56; shared with the v1 dispatch until #65 deleted it): each one waits for herdr to be ready for the next —
 * the pane's shell (`agent_pane_busy`), the agent's interactive readiness (`agent.get`),
 * the prompt's acceptance (`agent_not_ready`). Nothing is ever sent early: every
 * refused attempt is an error line in herdr's server log (verified live).
 *
 * `tool` names the caller in the one error this module builds itself.
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import { peek, type AgentInfo } from "../herdr-types.ts";

/**
 * `tab.create` / `pane.split` / `workspace.create` answer before the pane's shell
 * is up; `agent.start` on such a pane answers `agent_pane_busy — … is not an
 * available shell` (verified live, herdr 0.9.5). Bounded retry until it is.
 */
export const PANE_BUSY_CODE = "agent_pane_busy";
export const PANE_READY_RETRY_MS = 250;
export const PANE_READY_WAIT_MS = 15_000;

/**
 * Readiness (verified live): the socket `agent.start` answers at once with
 * `launch_pending: true`; the server clears it by itself (~3 s for pi) and sets
 * `interactive_ready: true`. Until then `agent.prompt` answers `agent_not_ready`
 * and sends nothing — and every such attempt is an error line in herdr's server
 * log — so the prompt is never sent before `agent.get` reports the agent ready.
 * `agent.wait` is NOT a readiness gate: it answered `idle` ~500 ms after the
 * launch, before readiness.
 */
export const READY_POLL_MS = 250;

/** Safety net around `agent.prompt`: `agent_not_ready` sends nothing (verified live); retried until accepted. */
export const AGENT_NOT_READY_CODE = "agent_not_ready";
export const PROMPT_RETRY_MS = 300;
export const PROMPT_WAIT_MS = 60_000;

/** `agent.start`, retried while the pane's shell is not up yet. */
export async function startWhenPaneReady(client: HerdrClient, opts: Parameters<HerdrClient["startAgent"]>[0] & { retryMs: number }, waitMs: number): Promise<AgentInfo> {
	// `retryMs` is ours, not herdr's: it never travels in the request.
	const { retryMs, ...start } = opts;
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			return await client.startAgent(start);
		} catch (err) {
			if (!(err instanceof HerdrMethodError) || err.code !== PANE_BUSY_CODE || Date.now() + retryMs > deadline) throw err;
			await new Promise((resolve) => setTimeout(resolve, retryMs));
		}
	}
}

/** The last `agent.get` answer while waiting: the agent, or herdr's error text. */
export type Readiness = { kind: "agent"; agent: AgentInfo } | { kind: "error"; message: string };

async function readinessOf(client: HerdrClient, name: string): Promise<Readiness> {
	try {
		return { kind: "agent", agent: await client.getAgent(name) };
	} catch (err) {
		if (err instanceof HerdrUnavailableError) throw err;
		return { kind: "error", message: withoutPrefix(err) };
	}
}

/**
 * Polls `agent.get` until the agent is interactive (never prompts a pending launch).
 * On timeout: a startup failure that names the last `agent.get` and `agent.explain`.
 */
export async function waitInteractive(client: HerdrClient, ctx: { name: string; waitMs: number; pollMs: number; tool: string }): Promise<AgentInfo> {
	const { name, waitMs, pollMs, tool } = ctx;
	const deadline = Date.now() + waitMs;
	for (;;) {
		const readiness = await readinessOf(client, name);
		// Ready = herdr says so, or the agent is blocked at startup (alive, waiting for a human):
		// then the prompt is refused with `agent_blocked` and the launch stays live.
		// A pending launch that reports `blocked` is NOT blocked for real: keep polling.
		const agent = readiness.kind === "agent" ? readiness.agent : undefined;
		const ready = agent?.interactive_ready === true || (agent?.agent_status === "blocked" && agent.launch_pending !== true);
		if (agent && ready) return agent;
		if (Date.now() + pollMs > deadline) throw await notInteractive(client, { name, waitMs, last: readiness, tool });
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

async function notInteractive(client: HerdrClient, ctx: { name: string; waitMs: number; last: Readiness; tool: string }): Promise<HerdrToolsError> {
	const { name, waitMs, last, tool } = ctx;
	const getLast = last.kind === "agent" ? `agent_status=${last.agent.agent_status} launch_pending=${last.agent.launch_pending === true} interactive_ready=${last.agent.interactive_ready === true}` : last.message;
	const explained = await client.explainAgent(name).then((x) => peek(x, 400), (err: unknown) => `unavailable: ${withoutPrefix(err)}`);
	return HerdrToolsError.validation(`${tool} agent.start`, `${name} did not become interactive within ${waitMs} ms — agent.get: ${getLast}; agent.explain: ${explained}`);
}

/** `agent.prompt`, retried while the agent is still booting (`agent_not_ready` sends nothing). */
export async function promptWhenReady(client: HerdrClient, opts: { target: string; text: string; retryMs: number }, waitMs: number): Promise<AgentInfo> {
	const { retryMs, ...prompt } = opts;
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			return await client.promptAgent(prompt);
		} catch (err) {
			if (!(err instanceof HerdrMethodError) || err.code !== AGENT_NOT_READY_CODE || Date.now() + retryMs > deadline) throw err;
			await new Promise((resolve) => setTimeout(resolve, retryMs));
		}
	}
}
