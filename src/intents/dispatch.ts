/**
 * `herdr_dispatch` — launch an agent with a task in ONE call (spec §5):
 * validate → resolve name → create topology → `agent.start` → `agent.prompt` →
 * register with the lifecycle → return. The result arrives as a notification.
 *
 * Validations happen before any effect. The agent name is reserved synchronously
 * when it is resolved, so two concurrent dispatches never share one. Failures of
 * `agent.start` / `agent.prompt` roll back conservatively: the created topology is
 * closed, and when that close fails too the error names BOTH failures and the
 * dispatch stays registered as live — `herdr_close` can close it — because a tab
 * left open silently is worse than a long message.
 *
 * How the child pi starts (#39, spec §4.2) comes from param > config > builtin:
 * the config is read again on every dispatch (`loadConfig`), merged key by key
 * (`mergeInput`) and turned into argv (`buildPiArgs`) before anything is created.
 */
import { AGENT_BLOCKED, AGENT_READY_WAIT_MS, type HerdrClient } from "../client/herdr.ts";
import { type CreatedTopology, closeTopology } from "../client/topology.ts";
import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import { peek, type AgentInfo, type Topology } from "../herdr-types.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import { type DispatchRecord, type DispatchRegistry } from "../lifecycle/registry.ts";
import { assertHerdrEnv } from "../transport/resolve.ts";
import type { InvalidationFeed } from "../state/feed.ts";
import { isTopology, loadConfig, mergeInput, TOPOLOGIES, type DispatchDefaults } from "../config.ts";
import { assertValidName, resolveAgentName } from "./names.ts";
import { assertDirectory, effectiveTask, taskTitle } from "./task.ts";
import { buildPiArgs } from "../piargs.ts";
import { effectiveTiers } from "../tiers.ts";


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
export const DEFAULT_KIND = "pi";

/** Params that become flags of the pi CLI (spec §4.2, built in #39): refused with kind ≠ pi. */
export const PI_FLAG_KEYS = ["skills", "extensions", "contextFiles", "appendSystemPrompt", "tier", "model", "thinking"] as const;
/** Params of the worktree ticket (#38): accepted nowhere yet, so they are refused honestly. */
export const PENDING_KEYS = ["worktree", "setupCommand"] as const;
/** Config keys that are pi CLI flags: meaningless for any other kind, hence only reported there. */
const CONFIG_FLAG_KEYS = ["skills", "extensions", "contextFiles", "appendSystemPrompt"] as const;

export interface DispatchArgs {
	task?: string;
	taskRef?: string;
	name?: string;
	cwd?: string;
	topology?: string;
	kind?: string;
	keepOpen?: boolean;
	/** Pi CLI flags (#39): each one, when given, wins over the config (§8) and the builtin. */
	skills?: boolean | string[];
	extensions?: boolean | string[];
	contextFiles?: boolean;
	appendSystemPrompt?: string;
	tier?: string;
	model?: string;
	thinking?: string;
	/** Refused until the worktree ticket (#38) builds them. */
	worktree?: boolean;
	setupCommand?: string;
}

export interface DispatchEnv {
	/** This pi's environment: HERDR_PANE_ID / HERDR_WORKSPACE_ID anchor the topology. */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd (default for the agent). */
	cwd: string;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	feed: InvalidationFeed;
	/** pi's agent dir of this session (`getAgentDir()`): the config file, the skills/extensions a list names, the state integration. */
	agentDir: string;
	/** This extension's entry file as it was loaded: injected into the child so it gets the herdr tools. */
	selfExtension: string;
	/** How long `agent.start` is retried while the pane's shell is not up yet (tests shorten it). */
	paneReadyWaitMs?: number;
	/** How long `agent.prompt` is retried while the agent is still booting (tests shorten it). */
	promptWaitMs?: number;
	/** How long readiness is polled after `agent.start` (tests shorten it). */
	readyWaitMs?: number;
	/** Test seams: the retry/poll cadence of the three waits above (defaults are the production constants). */
	paneReadyRetryMs?: number;
	promptRetryMs?: number;
	readyPollMs?: number;
}

export interface DispatchResult {
	agent: string;
	taskId: string;
	paneId: string;
	tabId: string;
	workspaceId: string;
	keepOpen: boolean;
	initialBlocked: boolean;
	/** What the config file had to say (unknown keys, migration…): shown once per session by the glue. */
	configWarnings: string[];
	text: string;
}

interface Plan {
	task: string;
	title: string;
	name: string | undefined;
	cwd: string;
	topology: Topology;
	kind: string;
	keepOpen: boolean;
	/** The child's argv (`agent.start {args}`): the pi flags for kind pi, nothing for any other agent. */
	piArgs: string[];
	/** Config keys that would have been pi flags, ignored because the agent is not a pi: reported, never fatal. */
	ignoredConfigFlags: string[];
}

export async function dispatch(client: HerdrClient, args: DispatchArgs, env: DispatchEnv): Promise<DispatchResult> {
	// 1. Everything that can fail without touching herdr (spec §4.2): the config is read again now.
	const config = loadConfig({ agentDir: env.agentDir });
	const plan = planDispatch(args, env, config.defaults);
	// 2. Task id reserved synchronously, before the first await that follows a side effect.
	const taskId = env.registry.reserveTaskId();
	const snapshot = await client.snapshot();
	const name = resolveAgentName({ task: plan.task, explicit: plan.name, taken: liveNames(snapshot.agents, env.registry), taskId });
	// Reserved in the SAME synchronous block: a concurrent dispatch now sees it as taken.
	env.registry.reserveName(name);
	// 3. Topology, then the agent; a failure after the topology exists is rolled back.
	let created: CreatedTopology;
	try {
		created = await createTopology(client, plan, { name, env: env.env });
	} catch (err) {
		env.registry.releaseName(name);
		throw err;
	}
	const record: Omit<DispatchRecord, "status"> = {
		agent: name,
		taskId,
		topology: plan.topology,
		targetId: targetOf(plan.topology, created),
		paneId: created.paneId,
		tabId: created.tabId,
		workspaceId: created.workspaceId,
		cwd: plan.cwd,
		keepOpen: plan.keepOpen,
		createdAt: Date.now(),
		kind: plan.kind,
		title: plan.title,
	};
	const piArgs = plan.piArgs;
	let started: AgentInfo | undefined;
	let initial: AgentInfo;
	let initialBlocked = false;
	try {
		started = await startWhenPaneReady(client, { name, kind: plan.kind, paneId: created.paneId, args: piArgs, timeoutMs: AGENT_READY_WAIT_MS, retryMs: env.paneReadyRetryMs ?? PANE_READY_RETRY_MS }, env.paneReadyWaitMs ?? PANE_READY_WAIT_MS);
		await waitInteractive(client, { name, waitMs: env.readyWaitMs ?? AGENT_READY_WAIT_MS, pollMs: env.readyPollMs ?? READY_POLL_MS });
		initial = await promptWhenReady(client, { target: name, text: plan.task, retryMs: env.promptRetryMs ?? PROMPT_RETRY_MS }, env.promptWaitMs ?? PROMPT_WAIT_MS);
	} catch (err) {
		if (err instanceof HerdrMethodError && err.code === AGENT_BLOCKED && started) {
			initialBlocked = true;
			initial = (await currentAgent(client, name)) ?? { ...started, agent_status: "blocked" };
		} else {
			throw await rollback(client, { record, cause: err, registry: env.registry });
		}
	}
	// 4. Watched from now on; the lifecycle notifies and (unless keepOpen) closes on settle.
	env.lifecycle.register({ record, initial });
	const feedNote = await feedNoteAfterDispatch(env.feed);
	const text = dispatchReport({ agent: name, taskId, topology: plan.topology, target: record.targetId, paneId: created.paneId, keepOpen: plan.keepOpen, initialBlocked, feedNote });
	const ignored = plan.ignoredConfigFlags.length > 0 ? [`${plan.ignoredConfigFlags.join("/")} del config ignoradas: solo aplican a kind "pi" y el config fija kind "${plan.kind}"`] : [];
	return { agent: name, taskId, paneId: created.paneId, tabId: created.tabId, workspaceId: created.workspaceId, keepOpen: plan.keepOpen, initialBlocked, configWarnings: [...config.warnings, ...ignored], text };
}

/**
 * Pure (plus reading the task file, the cwd and the config's resources): no herdr call, no effect.
 * `defaults` = the config file's valid keys (spec §8); every param wins over it.
 */
export function planDispatch(args: DispatchArgs, env: DispatchEnv, defaults: DispatchDefaults = {}): Plan {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	assertHerdrEnv(env.env);
	const task = effectiveTask(args, { cwd: env.cwd, home: env.env.HOME });
	const merged = mergeInput(args, defaults);
	const kind = parseKind(merged.kind);
	assertNoPiFlags(args, kind);
	assertNotPending(args);
	const topology = merged.topology === undefined || merged.topology === "" ? "tab" : isTopology(merged.topology) ? merged.topology : invalidTopology(merged.topology);
	if (topology === "tab" && !env.env.HERDR_WORKSPACE_ID) {
		throw HerdrToolsError.validation("herdr_dispatch topology tab", "HERDR_WORKSPACE_ID ausente — no se puede anclar la tab a la workspace de esta sesión");
	}
	if (topology === "pane" && !env.env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation("herdr_dispatch topology pane", "HERDR_PANE_ID ausente — no se sabe de qué panel hacer el split");
	}
	const cwd = args.cwd?.trim() || env.cwd;
	assertDirectory(cwd);
	if (merged.keepOpen !== undefined && typeof merged.keepOpen !== "boolean") {
		throw HerdrToolsError.validation("herdr_dispatch keepOpen", `debe ser true o false (recibido ${JSON.stringify(merged.keepOpen)})`);
	}
	// An invalid explicit name fails here, before the snapshot: it never touches herdr.
	const name = args.name?.trim() ? assertValidName(args.name.trim()) : undefined;
	// The child's argv, validated and resolved (names → paths) before anything is created.
	const piArgs =
		kind === DEFAULT_KIND
			? buildPiArgs(
				{
					skills: merged.skills,
					extensions: merged.extensions,
					contextFiles: merged.contextFiles,
					appendSystemPrompt: merged.appendSystemPrompt,
					tier: args.tier,
					model: args.model,
					thinking: args.thinking,
					tiers: effectiveTiers(defaults.tiers),
				},
				{ agentDir: env.agentDir, home: env.env.HOME, cwd: env.cwd, selfExtension: env.selfExtension },
			).args
			: [];
	// Pi flags set in the CONFIG with another kind: the file never breaks a dispatch (config.ts), so they are only reported.
	const ignoredConfigFlags = kind === DEFAULT_KIND ? [] : CONFIG_FLAG_KEYS.filter((key) => defaults[key] !== undefined);
	return { task, title: taskTitle(task), name, cwd, topology, kind, keepOpen: merged.keepOpen === true, piArgs, ignoredConfigFlags };
}

function invalidTopology(value: unknown): never {
	throw HerdrToolsError.validation(`herdr_dispatch topology "${String(value)}"`, `debe ser uno de ${TOPOLOGIES.join("|")}`);
}

/** Empty or absent = pi; anything but a string is refused by name. */
function parseKind(value: unknown): string {
	if (value === undefined || value === "") return DEFAULT_KIND;
	if (typeof value !== "string") throw HerdrToolsError.validation("herdr_dispatch kind", `debe ser un nombre de agente (recibido ${JSON.stringify(value)})`);
	return value.trim() || DEFAULT_KIND;
}

function assertNoPiFlags(args: DispatchArgs, kind: string): void {
	const present = PI_FLAG_KEYS.filter((key) => args[key] !== undefined);
	if (present.length === 0) return;
	if (kind !== DEFAULT_KIND) {
		throw HerdrToolsError.validation(
			`herdr_dispatch ${present.join("/")}`,
			`solo aplican a kind "pi" (pedido: "${kind}"): son flags de la CLI de pi. Quita esos params o usa kind pi`,
		);
	}
}

function assertNotPending(args: DispatchArgs): void {
	const present = PENDING_KEYS.filter((key) => args[key] !== undefined);
	if (present.length === 0) return;
	throw HerdrToolsError.validation(`herdr_dispatch ${present.join("/")}`, "aún no están disponibles en esta versión de la extensión (llegan con el ticket de worktree); quítalos");
}



function liveNames(agents: AgentInfo[], registry: DispatchRegistry): Set<string> {
	const taken = new Set<string>();
	for (const a of agents) if (a.name) taken.add(a.name);
	for (const n of registry.liveNames()) taken.add(n);
	return taken;
}

/** tab → in THIS session's workspace; pane → split of THIS session's pane; workspace → a new one labelled with the name. */
async function createTopology(
	client: HerdrClient,
	plan: Plan,
	opts: { name: string; env: Record<string, string | undefined> },
): Promise<CreatedTopology> {
	if (plan.topology === "pane") return client.splitPane({ cwd: plan.cwd, targetPaneId: opts.env.HERDR_PANE_ID ?? "" });
	if (plan.topology === "workspace") return client.createWorkspace({ cwd: plan.cwd, label: opts.name });
	return client.createTab({ cwd: plan.cwd, label: opts.name, workspaceId: opts.env.HERDR_WORKSPACE_ID ?? "" });
}

function targetOf(topology: Topology, created: CreatedTopology): string {
	return topology === "tab" ? created.tabId : topology === "pane" ? created.paneId : created.workspaceId;
}

async function startWhenPaneReady(client: HerdrClient, opts: Parameters<HerdrClient["startAgent"]>[0] & { retryMs: number }, waitMs: number): Promise<AgentInfo> {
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
type Readiness = { kind: "agent"; agent: AgentInfo } | { kind: "error"; message: string };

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
async function waitInteractive(client: HerdrClient, ctx: { name: string; waitMs: number; pollMs: number }): Promise<AgentInfo> {
	const { name, waitMs, pollMs } = ctx;
	const deadline = Date.now() + waitMs;
	for (;;) {
		const readiness = await readinessOf(client, name);
		// Ready = herdr says so, or the agent is blocked at startup (alive, waiting for a human):
		// then the prompt is refused with `agent_blocked` and the dispatch stays live (§5.1).
		// A pending launch that reports `blocked` is NOT blocked for real: keep polling.
		const agent = readiness.kind === "agent" ? readiness.agent : undefined;
		const ready = agent?.interactive_ready === true || (agent?.agent_status === "blocked" && agent.launch_pending !== true);
		if (agent && ready) return agent;
		if (Date.now() + pollMs > deadline) throw await notInteractive(client, { name, waitMs, last: readiness });
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

async function notInteractive(client: HerdrClient, ctx: { name: string; waitMs: number; last: Readiness }): Promise<HerdrToolsError> {
	const { name, waitMs, last } = ctx;
	const getLast = last.kind === "agent" ? `agent_status=${last.agent.agent_status} launch_pending=${last.agent.launch_pending === true} interactive_ready=${last.agent.interactive_ready === true}` : last.message;
	const explained = await client.explainAgent(name).then((x) => peek(x, 400), (err: unknown) => `no disponible: ${withoutPrefix(err)}`);
	return HerdrToolsError.validation("herdr_dispatch agent.start", `${name} no quedó interactivo en ${waitMs} ms — agent.get: ${getLast}; agent.explain: ${explained}`);
}

async function promptWhenReady(client: HerdrClient, opts: { target: string; text: string; retryMs: number }, waitMs: number): Promise<AgentInfo> {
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

async function currentAgent(client: HerdrClient, name: string): Promise<AgentInfo | undefined> {
	try {
		return await client.getAgent(name);
	} catch {
		return undefined;
	}
}

/**
 * Close what was created; the error always names the original failure and, if so, the
 * failed close. When the close fails too, the dispatch stays registered as live (with its
 * target) so `herdr_close` / `session_shutdown` can close it; otherwise the name is released.
 */
async function rollback(client: HerdrClient, ctx: { record: Omit<DispatchRecord, "status">; cause: unknown; registry: DispatchRegistry }): Promise<HerdrToolsError> {
	const { record, cause, registry } = ctx;
	const what = `herdr_dispatch rollback (${record.topology} ${record.targetId})`;
	try {
		await closeTopology(client, record);
	} catch (closeErr) {
		registry.add({ ...record, status: "live" });
		return HerdrToolsError.validation(what, `${withoutPrefix(cause)}; y el close de ${record.topology} ${record.targetId} TAMBIÉN falló: ${withoutPrefix(closeErr)} — el despacho queda registrado como vivo: ciérralo con herdr_close`);
	}
	registry.releaseName(record.agent);
	return HerdrToolsError.validation(what, `${withoutPrefix(cause)}; ${record.topology} ${record.targetId} cerrado`);
}

/** The feed is re-armed after a successful tool call (spec §6.2): honest note when it could not. */
async function feedNoteAfterDispatch(feed: InvalidationFeed): Promise<string | undefined> {
	try {
		await feed.ensureRunning();
		return undefined;
	} catch (err) {
		return `suscripción de eventos caída (${withoutPrefix(err)}): los eventos pueden no llegar; el feed se re-arma en la próxima tool call exitosa`;
	}
}

export function dispatchReport(r: {
	agent: string;
	taskId: string;
	topology: Topology;
	target: string;
	paneId: string;
	keepOpen: boolean;
	initialBlocked: boolean;
	feedNote?: string;
}): string {
	const parts = [`Despachado ${r.agent} en ${r.paneId} (task ${r.taskId} · ${r.topology} ${r.target}${r.keepOpen ? " · keepOpen" : ""}).`];
	if (r.initialBlocked) {
		parts.push("ATENCIÓN: el prompt inicial fue rechazado con agent_blocked — el agente espera aprobación o input en su pane; decídelo ahí. Recibirás sus eventos igualmente.");
	} else {
		parts.push("Recibirás el resultado como evento; sigue con tu trabajo.");
	}
	if (r.keepOpen) parts.push("keepOpen: el pane queda abierto tras cada settle; ciérralo con herdr_close.");
	if (r.feedNote) parts.push(`⚠ ${r.feedNote}`);
	return parts.join(" ");
}
