/**
 * `herdr_launch` (#56; spec D2, D8, D16): start an agent in herdr and return at once.
 * Nothing waits for it, nothing closes it later, nothing is persisted: the session
 * remembers it in memory only, so `herdr_close` can close it by name without `force`
 * and `herdr_status` can hint who launched it.
 *
 * The steps are those of the v1 dispatch (intents/dispatch.ts), without its lifecycle:
 * validate → snapshot → name → create the topology → start the agent → wait until it is
 * interactive → prompt it (when there is a task). A failed step undoes what the
 * previous ones created. No worktree and no setup here (#59 adds them).
 */

import { AGENT_BLOCKED, AGENT_READY_WAIT_MS, type HerdrClient } from "../client/herdr.ts";
import { type CreatedTopology, closeTopology, createTopology } from "../client/topology.ts";
import { isTopology, mergeInput, TOPOLOGIES } from "../config.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, SessionSnapshot, Topology } from "../herdr-types.ts";
import { buildPiArgs } from "../piargs.ts";
import { effectiveTiers } from "../tiers.ts";
import type { LaunchRecord, LaunchRegistry } from "../lifecycle/launches.ts";
import { PANE_READY_RETRY_MS, PANE_READY_WAIT_MS, PROMPT_RETRY_MS, PROMPT_WAIT_MS, READY_POLL_MS, promptWhenReady, startWhenPaneReady, waitInteractive } from "./agent-start.ts";
import type { DispatchRegistry } from "../lifecycle/registry.ts";
import { DEFAULT_KIND, assertNoPiFlags, parseKind } from "./dispatch.ts";
import { launchTrailer, orchestratorIdentity } from "./identity.ts";
import { assertValidName, freeName, slugify, withSuffix } from "./names.ts";
import { assertDirectory, effectiveTask } from "./task.ts";

/** Spec D8: the agent gets a workspace of its own, labelled with its name. */
export const LAUNCH_DEFAULT_TOPOLOGY: Topology = "workspace";
/** Without a task there is no slug to name the agent after. */
const LAUNCH_DEFAULT_NAME = "pi";

export interface LaunchArgs {
	task?: string;
	taskRef?: string;
	name?: string;
	cwd?: string;
	kind?: string;
	topology?: string;
	skills?: boolean | string[];
	extensions?: boolean | string[];
	contextFiles?: boolean;
	appendSystemPrompt?: string;
	tier?: string;
	model?: string;
	thinking?: string;
}

export interface LaunchEnv {
	/** This pi's environment: HERDR_PANE_ID / HERDR_WORKSPACE_ID anchor the topology. */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd (default for the agent). */
	cwd: string;
	launches: LaunchRegistry;
	/** The session's dispatches: while both tools coexist, a name one of them has in flight is taken too. */
	registry: Pick<DispatchRegistry, "liveNames">;
	/** pi's agent dir of this session (`getAgentDir()`): the skills/extensions a list names. */
	agentDir: string;
	/** This extension's entry file as it was loaded: injected into the child so it gets the herdr tools. */
	selfExtension: string;
	/** How long `agent.start` is retried while the pane's shell is not up yet (tests shorten it). */
	paneReadyWaitMs?: number;
	/** How long readiness is polled after `agent.start` (tests shorten it). */
	readyWaitMs?: number;
	/** How long `agent.prompt` is retried while the agent is still booting (tests shorten it). */
	promptWaitMs?: number;
	paneReadyRetryMs?: number;
	readyPollMs?: number;
	promptRetryMs?: number;
}

export interface LaunchResult {
	name: string;
	paneId: string;
	tabId: string;
	workspaceId: string;
	cwd: string;
	/** R2: herdr refused the prompt with `agent_blocked` — nothing was sent, the agent stays (it waits for a human). */
	blocked: boolean;
	text: string;
}

interface LaunchPlan {
	/** The final task text ("" = none). */
	task: string;
	name: string | undefined;
	cwd: string;
	topology: Topology;
	kind: string;
	piArgs: string[];
	/** The child has this extension (any kind pi: injected, or inherited from the user's settings with `extensions: true` — R1): the task gets the trailer. */
	carriesSelf: boolean;
}

/** Everything checked before any side effect: a bad input never reaches herdr. */
function planLaunch(args: LaunchArgs, env: LaunchEnv, tool: string): LaunchPlan {
	const kind = parseKind(args.kind, tool);
	assertNoPiFlags(args, kind, tool);
	const topology = args.topology === undefined || args.topology === "" ? LAUNCH_DEFAULT_TOPOLOGY : parseTopology(args.topology, tool);
	if (topology === "tab" && !env.env.HERDR_WORKSPACE_ID) {
		throw HerdrToolsError.validation(`${tool} topology tab`, "HERDR_WORKSPACE_ID ausente — no se puede anclar la tab a la workspace de esta sesión");
	}
	if (topology === "pane" && !env.env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation(`${tool} topology pane`, "HERDR_PANE_ID ausente — no se sabe de qué panel hacer el split");
	}
	const cwd = (args.cwd ?? "").trim() || env.cwd;
	assertDirectory(cwd, tool);
	const merged = mergeInput(args, {});
	const piArgs =
		kind === DEFAULT_KIND
			? buildPiArgs(
					{ skills: merged.skills, extensions: merged.extensions, contextFiles: merged.contextFiles, appendSystemPrompt: merged.appendSystemPrompt, tier: args.tier, model: args.model, thinking: args.thinking, tiers: effectiveTiers() },
					{ agentDir: env.agentDir, home: env.env.HOME, cwd: env.cwd, selfExtension: env.selfExtension, tool },
				).args
			: [];
	// R1: with `extensions: true` nothing is injected, but the child inherits this package from the user's settings: it has the tools all the same.
	const carriesSelf = kind === DEFAULT_KIND;
	const task = hasTask(args) ? effectiveTask(args, { cwd: env.cwd, home: env.env.HOME }, tool) : "";
	const name = args.name === undefined || args.name.trim() === "" ? undefined : assertValidName(args.name.trim(), `${tool} name \"${args.name.trim()}\"`);
	return { task, name, cwd, topology, kind, piArgs, carriesSelf };
}

/** The three of v1 (config.ts `TOPOLOGIES`), named like every other refused value. */
function parseTopology(value: string, tool: string): Topology {
	const t = value.trim();
	if (!isTopology(t)) throw HerdrToolsError.validation(`${tool} topology "${t}"`, `debe ser uno de ${TOPOLOGIES.join("|")}`);
	return t;
}

function hasTask(args: LaunchArgs): boolean {
	return (args.task?.trim() ?? "") !== "" || (args.taskRef?.trim() ?? "") !== "";
}

/** The live names a new agent must not take: herdr's agents, what this session launched, and what its dispatches reserved. */
function liveNames(agents: AgentInfo[], env: LaunchEnv): Set<string> {
	const taken = new Set<string>();
	for (const a of agents) if (a.name) taken.add(a.name);
	for (const r of env.launches.live()) taken.add(r.name);
	for (const n of env.registry.liveNames()) taken.add(n);
	return taken;
}

/** Explicit: validated, and a collision is an error with the `-2` suggestion. Default: slug of the task (or `pi`), then `-2`..`-99`. */
interface NameCommand {
	plan: LaunchPlan;
	snapshot: SessionSnapshot;
	env: LaunchEnv;
	tool: string;
}

function resolveName({ plan, snapshot, env, tool }: NameCommand): string {
	const taken = liveNames(snapshot.agents, env);
	if (plan.name !== undefined) {
		if (taken.has(plan.name)) throw HerdrToolsError.validation(`${tool} name "${plan.name}"`, `ya existe un agente vivo con ese nombre; prueba "${withSuffix(plan.name, "-2")}"`);
		return plan.name;
	}
	const base = slugify(plan.task) || LAUNCH_DEFAULT_NAME;
	return freeName(base, taken, `${tool} name "${base}"`);
}

/**
 * Starts the agent and returns at once. A failed step undoes what the previous ones
 * created (the topology is closed); the error names the step, herdr's reason and what
 * was undone. The session's record is taken when the name is resolved — before anything
 * is created — so a concurrent launch never takes the same name.
 */
export async function launch(client: HerdrClient, args: LaunchArgs, env: LaunchEnv): Promise<LaunchResult> {
	const { name, created, plan, record, text } = await launchWithoutPrompt({ client, args, env, tool: "herdr_launch" });
	let blocked = false;
	if (text) {
		try {
			await promptWhenReady(client, { target: name, text, retryMs: env.promptRetryMs ?? PROMPT_RETRY_MS }, env.promptWaitMs ?? PROMPT_WAIT_MS);
		} catch (cause) {
			// R2: blocked when the prompt is submitted — nothing was sent; the agent waits for a human, so it is kept.
			if (!(cause instanceof HerdrMethodError && cause.code === AGENT_BLOCKED)) await rollbackLaunch({ client, env, record, cause, tool: "herdr_launch" });
			blocked = true;
		}
	}
	return { name, ...created, cwd: plan.cwd, blocked, text: launchedText(name, plan, created, blocked ? "blocked" : plan.task ? "prompted" : "none") };
}

/** A launch up to an interactive agent, before anything is submitted: what `herdr_delegate` (#60) hands its settle job. */
export interface PreparedLaunch {
	name: string;
	created: CreatedTopology;
	plan: LaunchPlan;
	record: LaunchRecord;
	/** The task with the mailbox trailer when the child carries this extension ("" without a task). */
	text: string;
}

/**
 * The launch steps up to an interactive, un-prompted agent: validate → snapshot → name → create →
 * start → wait. A failed step undoes what the previous ones created. The session's record is taken
 * when the name is resolved — before anything is created — so a concurrent launch never takes the
 * same name. `herdr_launch` prompts from here; `herdr_delegate` (#60) leaves the one submission to
 * its settle job (D3).
 */
export interface LaunchCommand {
	client: HerdrClient;
	args: LaunchArgs;
	env: LaunchEnv;
	tool?: string;
}

export async function launchWithoutPrompt({ client, args, env, tool = "herdr_launch" }: LaunchCommand): Promise<PreparedLaunch> {
	const plan = planLaunch(args, env, tool);
	const snapshot = await client.snapshot();
	const name = resolveName({ plan, snapshot, env, tool });
	const record = env.launches.add({ name, topology: plan.topology, cwd: plan.cwd, createdAt: Date.now() });
	let created: CreatedTopology | undefined;
	try {
		created = await createTopology(client, plan, { name, env: env.env });
		env.launches.markCreated(record, created);
		await startWhenPaneReady(client, { name, kind: plan.kind, paneId: created.paneId, args: plan.piArgs, timeoutMs: AGENT_READY_WAIT_MS, retryMs: env.paneReadyRetryMs ?? PANE_READY_RETRY_MS }, env.paneReadyWaitMs ?? PANE_READY_WAIT_MS);
		await waitInteractive(client, { name, waitMs: env.readyWaitMs ?? AGENT_READY_WAIT_MS, pollMs: env.readyPollMs ?? READY_POLL_MS, tool });
		// The trailer names the orchestrator as herdr sees it now; ruling #40 as in v1: no pane of its own, no trailer.
		const self = orchestratorIdentity(snapshot, env.env);
		const text = plan.carriesSelf && self.paneId && plan.task ? `${plan.task}\n\n${launchTrailer(self)}` : plan.task;
		return { name, created, plan, record, text };
	} catch (cause) {
		// Nothing was created: nothing to undo — herdr's own error, as it came.
		if (!created) {
			env.launches.markClosed(record);
			throw cause;
		}
		return rollbackLaunch({ client, env, record, cause, tool }); // always throws: the error says what was undone
	}
}

/**
 * Closes what the launch created and throws the error that says what was undone: the step's failure, then
 * the close, both naming `topology id · name` (the model closes by name). Exported for `herdr_delegate` (#60). When herdr refuses the close too,
 * the error names both and the record stays live — `herdr_close` can retry.
 */
export interface RollbackCommand {
	client: HerdrClient;
	env: LaunchEnv;
	record: LaunchRecord;
	cause: unknown;
	tool?: string;
}

export async function rollbackLaunch({ client, env, record, cause, tool = "herdr_launch" }: RollbackCommand): Promise<never> {
	const where = `${record.topology} ${record.targetId} · ${record.name}`;
	let undone: string;
	try {
		await closeTopology(client, record);
		env.launches.markClosed(record);
		undone = `${where} cerrado`;
	} catch (closeErr) {
		undone = `${where} TAMBIÉN falló al cerrar: ${withoutPrefix(closeErr)} — sigue siendo de esta sesión: ciérralo con herdr_close`;
	}
	throw HerdrToolsError.validation(`${tool} rollback (${where})`, `${withoutPrefix(cause)}; ${undone}`);
}

/** What became of the launch: no task (idle), prompted, or kept blocked (R2). */
function launchedText(name: string, plan: LaunchPlan, created: CreatedTopology, state: "none" | "prompted" | "blocked"): string {
	const where = plan.topology === "workspace" ? `workspace ${created.workspaceId} "${name}" · tab ${created.tabId}` : plan.topology === "tab" ? `tab ${created.tabId} en la workspace ${created.workspaceId}` : `panel ${created.paneId} junto al tuyo`;
	const head = `Lanzado ${name} en ${created.paneId} (${where} · cwd ${plan.cwd}).`;
	if (state === "blocked") {
		return `${head} ATENCIÓN: el encargo NO se envió — herdr lo rechazó con agent_blocked: ${name} espera aprobación o input de un humano en ${created.paneId}. Decide ahí; cuando pase a idle, pásale el encargo con herdr_send.`;
	}
	if (state === "none") return `${head} Sin encargo: queda idle, listo para que le escribas (herdr_send) o para un humano.`;
	return `${head} No espera nada: consulta su estado con herdr_status, lee su salida con herdr_read, ciérralo con herdr_close.`;
}
