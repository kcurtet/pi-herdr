/**
 * The client the intents talk to. Owns availability and the transport:
 * the first call of a session pings (protocol check); a herdr that dies
 * mid-session makes the next call probe again instead of trusting the cache.
 *
 * Two wire shapes below it: `Transport` (one connection per request) and
 * `EventTransport` (one long-lived connection per subscription set, #34).
 */
import { ping } from "../transport/ping.ts";
import { assertHerdrEnv } from "../transport/resolve.ts";
import { socketTransport, CONTROL_TIMEOUT_MS, type Transport } from "../transport/socket.ts";
import { socketEventTransport, type EventConnection, type EventStreamHandlers, type EventTransport } from "../transport/events.ts";
import {
	explainAgent,
	getAgent,
	listAgents,
	promptAgent,
	readAgent,
	sendAgentKeys,
	startAgent,
	waitAgent,
	type AgentReadOptions,
	type PromptAgentOptions,
	type PromptWait,
	type StartAgentOptions,
	type WaitAgentOptions,
} from "./agent.ts";
import { readPane, sendKeys, sendText, waitForOutput, type PaneReadOptions, type WaitOutputOptions } from "./pane.ts";
import { fetchSnapshot } from "./session.ts";
import {
	focusTarget,
	movePane,
	renameTarget,
	resizePane,
	swapPane,
	zoomPane,
	type LabeledTarget,
	type MovePaneParams,
	type PaneMoveResult,
	type PaneResizeResult,
	type PaneSwapResult,
	type PaneZoomResult,
	type RenameTargetParams,
	type SwapPaneParams,
	type TargetKind,
} from "./layout.ts";
import { closeTarget, createTab, createWorkspace, splitPane, type CreateTabOptions, type CreateWorkspaceOptions, type CreatedTopology, type SplitPaneOptions } from "./topology.ts";
import { createWorktree, removeWorktree, type CreateWorktreeOptions, type CreatedWorktree, type RemoveWorktreeOptions, type WorktreeRemoved } from "./worktree.ts";
import { HerdrMethodError, HerdrScreenUnreadableError, HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, EventEnvelope, OutputMatched, PaneReadResult, Pong, SessionSnapshot, Subscription } from "../herdr-types.ts";

export interface HerdrClient {
	/** Resolves with the pong, or throws `HerdrUnavailableError` (HERDR_ENV ausente · socket inaccesible · protocolo ≠ 22). */
	ensureAvailable(): Promise<Pong>;
	snapshot(): Promise<SessionSnapshot>;
	/** Part of the client API; no consumer in the spec yet. */
	listAgents(): Promise<AgentInfo[]>;
	/** Spec §6.3 anti-blip: re-check an agent's status before acting on a settle. */
	getAgent(target: string): Promise<AgentInfo>;
	/** Detection/readiness state of an agent (diagnostics only). */
	explainAgent(target: string): Promise<Record<string, unknown>>;
	readAgent(target: string, opts: AgentReadOptions): Promise<PaneReadResult>;
	readPane(paneId: string, opts: PaneReadOptions): Promise<PaneReadResult>;
	movePane(params: MovePaneParams): Promise<PaneMoveResult>;
	swapPane(params: SwapPaneParams): Promise<PaneSwapResult>;
	resizePane(params: { paneId: string; direction: string; amount?: number }): Promise<PaneResizeResult>;
	zoomPane(params: { paneId: string; mode: "on" | "off" | "toggle" }): Promise<PaneZoomResult>;
	renameTarget(params: RenameTargetParams): Promise<LabeledTarget>;
	focusTarget(kind: TargetKind, id: string): Promise<LabeledTarget>;
	createTab(opts: CreateTabOptions): Promise<CreatedTopology>;
	splitPane(opts: SplitPaneOptions): Promise<CreatedTopology>;
	createWorkspace(opts: CreateWorkspaceOptions): Promise<CreatedTopology>;
	/** Native worktree (#38, spec §5.3): always a workspace of its own, the pane's cwd = the checkout. */
	createWorktree(opts: CreateWorktreeOptions): Promise<CreatedWorktree>;
	/** Closes that workspace; never touches the branch (spec §5.4). `force` only from the launch's undo of a failed setup (#59). */
	removeWorktree(workspaceId: string, opts?: RemoveWorktreeOptions): Promise<WorktreeRemoved>;
	closeTab(tabId: string): Promise<void>;
	closePane(paneId: string): Promise<void>;
	closeWorkspace(workspaceId: string): Promise<void>;
	/** Types literal text into a pane — no Enter (verified live). */
	sendText(paneId: string, text: string): Promise<void>;
	/** Key presses to a pane (`keys` is always an array on the wire). */
	sendKeys(paneId: string, keys: string[]): Promise<void>;
	/** Key presses to a named agent (`agent.send_keys`). */
	sendAgentKeys(target: string, keys: string[]): Promise<void>;
	/** Waits ≤ `timeoutMs` for a line; rejects with `HerdrMethodError` code `timeout` when none matched. */
	waitForOutput(paneId: string, opts: WaitOutputOptions): Promise<OutputMatched>;
	/**
	 * Launches the agent. `timeoutMs` travels as `timeout_ms` for compatibility only: the live
	 * server (0.9.5) answers at once with `launch_pending: true` and never waits; readiness is
	 * `getAgent(...).interactive_ready`, polled by the caller.
	 */
	startAgent(opts: StartAgentOptions): Promise<AgentInfo>;
	/**
	 * Rejects with `HerdrMethodError` code `agent_blocked` when the agent is blocked (nothing was sent).
	 * With `wait` (#40) the call holds until the agent reaches one of `until` (slow transport: the
	 * wire must outlive the wait) and resolves with the agent as it is then; the deadline is code `timeout`.
	 */
	promptAgent(opts: PromptAgentOptions): Promise<AgentInfo>;
	/** Waits (≤ `timeoutMs`) for one of `until`; resolves with the matching event. */
	waitAgent(opts: WaitAgentOptions): Promise<EventEnvelope>;
	/** Opens the subscription connection; see `src/transport/events.ts` for the handshake. */
	subscribe(subscriptions: Subscription[], handlers: EventStreamHandlers): EventConnection;
}

/** The reads the status and read intents need: what the local client and a machine's client (#58) both answer. */
export type HerdrReadClient = Pick<HerdrClient, "snapshot" | "readAgent" | "readPane">;

export interface HerdrClientDeps {
	/** The environment of this pi; the socket path is read from it once, here. */
	env: Record<string, string | undefined>;
	/** Defaults to the unix socket at `env.HERDR_SOCKET_PATH`. */
	transport?: Transport;
	/** Defaults to the same unix socket, long-lived connections. */
	events?: EventTransport;
	/** Overrides of the wire deadlines per kind of request (`WIRE_TIMEOUTS`); tests shorten one. */
	wireTimeouts?: Partial<WireTimeouts>;
}

/** Startup budget of a dispatched agent: how long readiness is polled after `agent.start` (and the `timeout_ms` sent with it, compatibility only). */
export const AGENT_READY_WAIT_MS = 60_000;
/**
 * Wire deadline of the slow transport (`agent.start`): the schema's `timeout_ms` maximum. The waits `herdr_ask`
 * asks for get a margin of their own (`ASK_WIRE_TIMEOUT_MS`): at the limit the server's `timeout` must answer first.
 */
export const SLOW_REQUEST_TIMEOUT_MS = 300_000;
/** Longest wait `herdr_run` asks herdr for (spec §4.1 default 600000 ms = 10 min, also the cap). */
export const RUN_WAIT_MAX_MS = 600_000;
/** Default wait of `herdr_run` when `waitOutput.timeoutMs` is omitted. */
export const RUN_WAIT_DEFAULT_MS = 600_000;
/** Wire deadline of `pane.wait_for_output`: the longest wait plus a control command's margin. */
export const RUN_WAIT_WIRE_TIMEOUT_MS = RUN_WAIT_MAX_MS + 15_000;
/**
 * Wire deadline of the waits `herdr_ask` asks herdr for (`agent.prompt {wait}`, `agent.wait`): the longest wait a
 * caller may ask for is the schema's maximum (= `SLOW_REQUEST_TIMEOUT_MS`), and the wire must outlive it — at the
 * limit the server's `timeout` (the ask's `timeout` RESULT) is what answers, never the transport's error.
 */
export const ASK_WIRE_TIMEOUT_MS = SLOW_REQUEST_TIMEOUT_MS + 15_000;

/** The wire deadline of each kind of request: control commands, agent launch, output waits, the asks' waits. */
export const WIRE_TIMEOUTS = { control: CONTROL_TIMEOUT_MS, slow: SLOW_REQUEST_TIMEOUT_MS, wait: RUN_WAIT_WIRE_TIMEOUT_MS, ask: ASK_WIRE_TIMEOUT_MS } as const;
export type WireTimeouts = { [K in keyof typeof WIRE_TIMEOUTS]: number };

export function createClient(deps: HerdrClientDeps): HerdrClient {
	const { env } = deps;
	const timeouts = { ...WIRE_TIMEOUTS, ...deps.wireTimeouts };
	const wire = (timeoutMs: number): Transport => deps.transport ?? socketTransport({ socketPath: env.HERDR_SOCKET_PATH, timeoutMs });
	const transport = wire(timeouts.control);
	// Same socket, longer deadline: the agent launch calls (`agent.start`, `agent.wait`) go through it.
	const slowTransport = wire(timeouts.slow);
	// Same socket, the longest deadline: `pane.wait_for_output` holds the connection until a line matches or the wait is over.
	const waitTransport = wire(timeouts.wait);
	// Same socket, longer than any wait `herdr_ask` asks for: the server's `timeout` answers before the wire does.
	const askTransport = wire(timeouts.ask);
	const events = deps.events ?? socketEventTransport({ socketPath: env.HERDR_SOCKET_PATH });
	let pong: Pong | undefined;

	async function ensureAvailable(): Promise<Pong> {
		if (pong) return pong;
		assertHerdrEnv(env);
		pong = await ping(transport);
		return pong;
	}

	/** Every read goes through the gate; a herdr that vanished re-arms the probe. */
	async function guarded<T>(fn: () => Promise<T>): Promise<T> {
		await ensureAvailable();
		try {
			return await fn();
		} catch (err) {
			if (err instanceof HerdrUnavailableError) pong = undefined;
			throw err;
		}
	}

	return {
		ensureAvailable,
		snapshot: () => guarded(() => fetchSnapshot(transport)),
		listAgents: () => guarded(() => listAgents(transport)),
		getAgent: (target) => guarded(() => getAgent(transport, target)),
		explainAgent: (target) => guarded(() => explainAgent(transport, target)),
		readAgent: (target, opts) => guarded(() => readAgent(transport, target, opts)),
		readPane: (paneId, opts) => guarded(() => readPane(transport, paneId, opts)),
		movePane: (params) => guarded(() => movePane(transport, params)),
		swapPane: (params) => guarded(() => swapPane(transport, params)),
		resizePane: (params) => guarded(() => resizePane(transport, params)),
		zoomPane: (params) => guarded(() => zoomPane(transport, params)),
		renameTarget: (params) => guarded(() => renameTarget(transport, params)),
		focusTarget: (kind, id) => guarded(() => focusTarget(transport, kind, id)),
		createTab: (opts) => guarded(() => createTab(transport, opts)),
		splitPane: (opts) => guarded(() => splitPane(transport, opts)),
		createWorkspace: (opts) => guarded(() => createWorkspace(transport, opts)),
		createWorktree: (opts) => guarded(() => createWorktree(transport, opts)),
		removeWorktree: (workspaceId, opts) => guarded(() => removeWorktree(transport, workspaceId, opts)),
		closeTab: (tabId) => guarded(() => closeTarget(transport, { topology: "tab", id: tabId })),
		closePane: (paneId) => guarded(() => closeTarget(transport, { topology: "pane", id: paneId })),
		closeWorkspace: (workspaceId) => guarded(() => closeTarget(transport, { topology: "workspace", id: workspaceId })),
		sendText: (paneId, text) => guarded(() => sendText(transport, paneId, text)),
		sendKeys: (paneId, keys) => guarded(() => sendKeys(transport, paneId, keys)),
		sendAgentKeys: (target, keys) => guarded(() => sendAgentKeys(transport, target, keys)),
		waitForOutput: (paneId, opts) => guarded(() => waitForOutput(waitTransport, paneId, opts)),
		startAgent: (opts) => guarded(() => startAgent(slowTransport, opts)),
		// A prompt without `wait` is a control command; with it, the request is held like `agent.wait` (#40).
		promptAgent: (opts) => guarded(() => promptAgent(opts.wait ? askTransport : transport, opts)),
		waitAgent: (opts) => guarded(() => waitAgent(askTransport, opts)),
		subscribe: (subscriptions, handlers) => events.open({ subscriptions, handlers }),
	};
}

/** herdr's error code when an agent is working and its history beyond the visible area is refused. */
export const AGENT_NOT_IDLE = "agent_not_idle";

/** herdr's error code when `agent.prompt` targets a blocked agent (nothing was sent). */
export const AGENT_BLOCKED = "agent_blocked";

export type AgentOutput = { kind: "history" | "visible"; text: string };

/**
 * The one place that knows what to do with a working agent: `attempt` is the
 * history read; if herdr refuses it (`agent_not_idle`) the pane's visible screen
 * is read instead and the caller learns it from `kind`. Callers only render.
 * Reused by #34 for settle output.
 */
export async function readWithWorkingFallback(
	client: Pick<HerdrClient, "readPane">,
	opts: { rawLines: number; paneId: string } | { rawLines: number; locatePane: () => Promise<string> },
	attempt: () => Promise<PaneReadResult>,
): Promise<AgentOutput> {
	try {
		return { kind: "history", text: (await attempt()).text };
	} catch (err) {
		if (!(err instanceof HerdrMethodError) || err.code !== AGENT_NOT_IDLE) throw err;
		const paneId = "paneId" in opts ? opts.paneId : await opts.locatePane();
		try {
			return { kind: "visible", text: (await client.readPane(paneId, { rawLines: opts.rawLines, source: "visible" })).text };
		} catch (screenErr) {
			if (screenErr instanceof HerdrUnavailableError) throw screenErr;
			// Our own wording: herdr's not-idle hint speaks in CLI flags, the model uses tools.
			throw new HerdrScreenUnreadableError(withoutPrefix(screenErr));
		}
	}
}
