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
import { existsSync } from "node:fs";

import { AGENT_BLOCKED, AGENT_READY_WAIT_MS, type HerdrClient } from "../client/herdr.ts";
import { type CreatedTopology, closeTopology } from "../client/topology.ts";
import { mergeInput } from "../config.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, SessionSnapshot, Topology } from "../herdr-types.ts";
import { buildPiArgs } from "../piargs.ts";
import { effectiveTiers } from "../tiers.ts";
import type { LaunchRecord, LaunchRegistry } from "../lifecycle/launches.ts";
import { PANE_READY_RETRY_MS, PANE_READY_WAIT_MS, PROMPT_RETRY_MS, PROMPT_WAIT_MS, READY_POLL_MS, promptWhenReady, startWhenPaneReady, waitInteractive } from "./agent-start.ts";
import { DEFAULT_KIND, assertNoPiFlags } from "./dispatch.ts";
import { launchTrailer, orchestratorIdentity } from "./identity.ts";
import { assertValidName, freeName, slugify, withSuffix } from "./names.ts";
import { assertDirectory, effectiveTask } from "./task.ts";

export const LAUNCH_TOPOLOGIES = ["workspace", "tab", "pane"] as const satisfies readonly Topology[];
/** Spec D8: the agent gets a workspace of its own, labelled with its name. */
export const LAUNCH_DEFAULT_TOPOLOGY: Topology = "workspace";
/** Without a task there is no slug to name the agent after. */
export const LAUNCH_DEFAULT_NAME = "pi";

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
export function planLaunch(args: LaunchArgs, env: LaunchEnv): LaunchPlan {
	const kind = parseKind(args.kind);
	assertNoPiFlags(args, kind, "herdr_launch");
	const topology = args.topology === undefined || args.topology === "" ? LAUNCH_DEFAULT_TOPOLOGY : parseTopology(args.topology);
	if (topology === "tab" && !env.env.HERDR_WORKSPACE_ID) {
		throw HerdrToolsError.validation("herdr_launch topology tab", "HERDR_WORKSPACE_ID ausente — no se puede anclar la tab a la workspace de esta sesión");
	}
	if (topology === "pane" && !env.env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation("herdr_launch topology pane", "HERDR_PANE_ID ausente — no se sabe de qué panel hacer el split");
	}
	const cwd = (args.cwd ?? "").trim() || env.cwd;
	assertDirectory(cwd);
	const merged = mergeInput(args, {});
	const piArgs =
		kind === DEFAULT_KIND
			? buildPiArgs(
					{ skills: merged.skills, extensions: merged.extensions, contextFiles: merged.contextFiles, appendSystemPrompt: merged.appendSystemPrompt, tier: args.tier, model: args.model, thinking: args.thinking, tiers: effectiveTiers() },
					{ agentDir: env.agentDir, home: env.env.HOME, cwd: env.cwd, selfExtension: env.selfExtension },
				).args
			: [];
	// R1: with `extensions: true` nothing is injected, but the child inherits this package from the user's settings: it has the tools all the same.
	const carriesSelf = kind === DEFAULT_KIND;
	const task = hasTask(args) ? launchTask(args, env) : "";
	const name = args.name === undefined || args.name.trim() === "" ? undefined : assertValidName(args.name.trim(), `herdr_launch name \"${args.name.trim()}\"`);
	return { task, name, cwd, topology, kind, piArgs, carriesSelf };
}

function parseTopology(value: string): Topology {
	const t = value.trim();
	if (!LAUNCH_TOPOLOGIES.some((x) => x === t)) throw HerdrToolsError.validation("herdr_launch topology", `debe ser ${LAUNCH_TOPOLOGIES.join(" | ")}`);
	return t as Topology;
}

function parseKind(value: unknown): string {
	if (value === undefined || value === "") return DEFAULT_KIND;
	if (typeof value !== "string") throw HerdrToolsError.validation("herdr_launch kind", `debe ser un nombre de agente (recibido ${JSON.stringify(value)})`);
	return value.trim() || DEFAULT_KIND;
}

function hasTask(args: LaunchArgs): boolean {
	return (args.task?.trim() ?? "") !== "" || (args.taskRef?.trim() ?? "") !== "";
}

/** The task text (task.ts), with the errors relabelled for the launch. */
function launchTask(args: LaunchArgs, env: LaunchEnv): string {
	try {
		return effectiveTask(args, { cwd: env.cwd, home: env.env.HOME });
	} catch (err) {
		if (!(err instanceof HerdrToolsError)) throw err;
		throw HerdrToolsError.validation(err.message.replace("herdr-tools: herdr_dispatch ", "herdr_launch ").split(" — ")[0] as string, err.message.slice(err.message.indexOf(" — ") + 3));
	}
}

/** The live names a new agent must not take: herdr's agents and what this session launched. */
function liveNames(agents: AgentInfo[], launches: LaunchRegistry): Set<string> {
	const taken = new Set<string>();
	for (const a of agents) if (a.name) taken.add(a.name);
	for (const r of launches.live()) taken.add(r.name);
	return taken;
}

/** Explicit: validated, and a collision is an error with the `-2` suggestion. Default: slug of the task (or `pi`), then `-2`..`-99`. */
function resolveName(plan: LaunchPlan, snapshot: SessionSnapshot, env: LaunchEnv): string {
	const taken = liveNames(snapshot.agents, env.launches);
	if (plan.name !== undefined) {
		if (taken.has(plan.name)) throw HerdrToolsError.validation(`herdr_launch name "${plan.name}"`, `ya existe un agente vivo con ese nombre; prueba "${withSuffix(plan.name, "-2")}"`);
		return plan.name;
	}
	const base = slugify(plan.task) || LAUNCH_DEFAULT_NAME;
	return freeName(base, taken, `herdr_launch name "${base}"`);
}

/** What `herdr_close` closes: the tab, the pane, or the workspace the launch created. */
function targetOf(topology: Topology, created: CreatedTopology): string {
	return topology === "tab" ? created.tabId : topology === "pane" ? created.paneId : created.workspaceId;
}

function createTopology(client: HerdrClient, plan: LaunchPlan, env: LaunchEnv, name: string): Promise<CreatedTopology> {
	if (plan.topology === "pane") return client.splitPane({ cwd: plan.cwd, targetPaneId: env.env.HERDR_PANE_ID ?? "", direction: "right" });
	if (plan.topology === "tab") return client.createTab({ cwd: plan.cwd, label: name, workspaceId: env.env.HERDR_WORKSPACE_ID ?? "" });
	return client.createWorkspace({ cwd: plan.cwd, label: name });
}

/**
 * Starts the agent and returns at once. A failed step undoes what the previous ones
 * created (the topology is closed); the error names the step, herdr's reason and what
 * was undone. The session's record is taken when the name is resolved — before anything
 * is created — so a concurrent launch never takes the same name.
 */
export async function launch(client: HerdrClient, args: LaunchArgs, env: LaunchEnv): Promise<LaunchResult> {
	const plan = planLaunch(args, env);
	const snapshot = await client.snapshot();
	const name = resolveName(plan, snapshot, env);
	const record = env.launches.add({ name, topology: plan.topology, targetId: "", paneId: "", tabId: "", workspaceId: "", cwd: plan.cwd, createdAt: Date.now() });
	let created: CreatedTopology | undefined;
	try {
		created = await createTopology(client, plan, env, name);
		Object.assign(record, { targetId: targetOf(plan.topology, created), ...created });
		await startWhenPaneReady(client, { name, kind: plan.kind, paneId: created.paneId, args: plan.piArgs, timeoutMs: AGENT_READY_WAIT_MS, retryMs: env.paneReadyRetryMs ?? PANE_READY_RETRY_MS }, env.paneReadyWaitMs ?? PANE_READY_WAIT_MS);
		await waitInteractive(client, { name, waitMs: env.readyWaitMs ?? AGENT_READY_WAIT_MS, pollMs: env.readyPollMs ?? READY_POLL_MS, tool: "herdr_launch" });
	let blocked = false;
	if (plan.task) {
		// The trailer names the orchestrator as herdr sees it now; ruling #40 as in v1: no pane of its own, no trailer.
		const self = orchestratorIdentity(snapshot, env.env);
		const text = plan.carriesSelf && self.paneId ? `${plan.task}\n\n${launchTrailer(self)}` : plan.task;
		try {
			await promptWhenReady(client, { target: name, text, retryMs: env.promptRetryMs ?? PROMPT_RETRY_MS }, env.promptWaitMs ?? PROMPT_WAIT_MS);
		} catch (err) {
			// R2: blocked when the prompt is submitted — nothing was sent; the agent waits for a human, so it is kept.
			if (!(err instanceof HerdrMethodError && err.code === AGENT_BLOCKED)) throw err;
			blocked = true;
		}
	}
		return { name, ...created, cwd: plan.cwd, blocked, text: launchedText(name, plan, created, blocked ? "blocked" : plan.task ? "prompted" : "none") };
	} catch (cause) {
		if (created) await rollback(client, env, record, cause);
		else env.launches.markClosed(record);
		throw HerdrToolsError.validation(`herdr_launch rollback (${plan.topology} ${name})`, `${withoutPrefix(cause)}; ${plan.topology} ${targetLabel(plan, created)} cerrado`);
	}
}

function targetLabel(plan: LaunchPlan, created: CreatedTopology | undefined): string {
	return created ? targetOf(plan.topology, created) : "(nada creado)";
}

/** Closes what the launch created; when herdr refuses, the record stays live so `herdr_close` can retry. */
async function rollback(client: HerdrClient, env: LaunchEnv, record: LaunchRecord, cause: unknown): Promise<void> {
	try {
		await closeTopology(client, record);
		env.launches.markClosed(record);
	} catch (closeErr) {
		throw HerdrToolsError.validation(
			`herdr_launch rollback (${record.topology} ${record.targetId})`,
			`${withoutPrefix(cause)}; ${record.topology} ${record.targetId} TAMBIÉN falló al cerrar: ${withoutPrefix(closeErr)} — sigue siendo de esta sesión: ciérralo con herdr_close`,
		);
	}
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
