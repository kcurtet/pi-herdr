/**
 * `herdr_launch` (#56; spec D2, D8, D16): start an agent in herdr and return at once.
 * Nothing waits for it, nothing closes it later: the session remembers it — in memory,
 * and in its launch file since NUT-169, so it survives a `/reload` — so `herdr_close` can
 * close it by name without `force` and `herdr_status` can hint who launched it.
 *
 * A role by name (NUT-199): `profile` reads the role's file under the agent directory on the call and makes it
 * the base of the pi flags — thinking, tools, model, skills, extensions and the role's prompt — with the call's
 * explicit lists only narrowing it (`src/profiles.ts`); the result says the profile was applied.
 *
 * The steps are those of a launch, without a lifecycle (#65: the v1 dispatch is gone):
 * validate → detect the repo (R-59b, before anything is created; only when the worktree is asked — NUT-179) → snapshot → name →
 * create the worktree (when the call says `worktree: true`, or a preset carries it) or the topology → run the setup in
 * the worktree's pane, before the agent (#59, spec D7) → start the agent → wait until it is
 * interactive → prompt it (when there is a task). A failed step undoes what the previous ones
 * created (R-59a: the agent is never started when the setup failed). The session's record is the
 * watcher's source: a prompted launch is followed until it settles (#92).
 */

import { AGENT_BLOCKED, AGENT_READY_WAIT_MS, type HerdrClient } from "../client/herdr.ts";
import { isLinkedWorktree } from "../git.ts";
import { assertKnownModel, type ModelLookup } from "../models.ts";
import { type CreatedTopology, MalformedCreateError, carried, closeTopology, createTopology } from "../client/topology.ts";
import { hasWorktree } from "../client/worktree.ts";
import { durationError, parseDuration } from "../duration.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { isTopology, peek, TOPOLOGIES, type AgentInfo, type SessionSnapshot, type Topology } from "../herdr-types.ts";
import { mkdirSync, existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { buildPiArgs, type PiFlagsInput, withPromptFile } from "../piargs.ts";
import { composeProfile, type ComposedProfile, INHERIT_ALL, profileSummary, readProfile } from "../profiles.ts";
import { effectiveTiers } from "../tiers.ts";
import { type LaunchRecord, LaunchRegistry, targetFor } from "../session/launches.ts";
import { OwnedRegistry } from "../session/owned.ts";
import { assertHerdrEnv } from "../transport/resolve.ts";
import { PANE_READY_RETRY_MS, PANE_READY_WAIT_MS, PROMPT_RETRY_MS, PROMPT_WAIT_MS, READY_POLL_MS, promptWhenReady, startWhenPaneReady, waitInteractive } from "./agent-start.ts";
import { closeEmptyWorkspace } from "./close.ts";
import { formatDuration } from "./format.ts";
import { launchTrailer, orchestratorIdentity } from "./identity.ts";
import { assertValidName, freeName, slugify, suffixCandidates, withSuffix } from "./names.ts";
import { runCommand, type RunDeps } from "./run.ts";
import { assertDirectory, effectiveTask, readTaskFile } from "./task.ts";
import {
	branchExists,
	conventionWorktreePathFor,
	defaultBranch,
	deleteBranch,
	findRepoRoot,
	lastSetupOutcome,
	refuseSecondWorkspace,
	SETUP_LINES,
	SETUP_OUTPUT_TAIL_CHARS,
	SETUP_SENTINEL_RE,
	SETUP_TIMEOUT_MS,
	launchSetup,
	noSlash,
	sameCheckout,
	mainCheckoutOf,
	NO_MAIN_CHECKOUT,
	removeWorktreeByPath,
	setupCommandLine,
	setupOutputTail,
	worktreeDirExists,
	type Git,
	type LaunchSetup,
	type Repo,
} from "./worktree.ts";

/**
 * D28 (NUT-175): without a worktree an agent opens a tab of the launcher's workspace — a new workspace
 * (D8, `topology: "workspace"`) only when asked. A worktree always lives in a workspace of herdr's own, whatever this says.
 */
export const LAUNCH_DEFAULT_TOPOLOGY: Topology = "tab";
/** NUT-234: the size of the pane split asked by hand (`topology: "pane"`) — the only split a launch makes. */
export const BESIDE_RATIO = 0.45;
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
	/** The tools allowlist for pi's `--tools`: names or patterns (`herdr_*`); absent = untouched. With a `profile`, it may only narrow the role's. */
	tools?: string[];
	/** NUT-199: a role by name — its file (`<agentDir>/profiles/<role>.md`) is read on the call and is the base of the pi flags; absent → the flags are the call's own. */
	profile?: string;
	/** #59: a worktree of the repo `cwd` is in — `true` only when the call says so (NUT-179: a preset may carry it); absent or `false` → a normal launch, git never asked. */
	worktree?: boolean;
	/** #59: the one line run in the worktree's pane before the agent starts; absent or `"auto"` → what the lockfile says; `"none"` → nothing. */
	setupCommand?: string;
	/** #92: the watcher's clock while the agent works — `30s`, `45m`, `2h`; absent = no clock. */
	timeout?: string;
	/** #92: a clean settle (idle|done) closes what was launched; never on BLOCKED/GONE/TIMEOUT. Default off. */
	close?: boolean;
	/** D24a: the label of the workspace (or tab) it creates; absent or blank = the agent's name. Not with a worktree (there the label is the agent's name, #59). */
	label?: string;
}

export interface LaunchEnv {
	/** This pi's environment: HERDR_PANE_ID / HERDR_WORKSPACE_ID anchor the topology. */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd (default for the agent). */
	cwd: string;
	launches: LaunchRegistry;
	/** pi's agent dir of this session (`getAgentDir()`): the skills/extensions a list names. */
	agentDir: string;
	/** NUT-48: pi's model registry of this session (`ctx.modelRegistry`), through which a `model` is resolved before anything is created; absent when pi hands none — a `model` is then refused, never passed on unchecked. */
	modelRegistry?: ModelLookup;
	/** This extension's entry file as it was loaded: injected into the child that does not name its extensions, so it gets the herdr tools; with a list, only the list decides whether it carries it. */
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
	/** #59: the local git (detection, default branch, existing branches, the undo's `branch -d`). */
	git: Git;
	/** NUT-187: where a prompt text is written for the child — the extension derives it once (`<cacheRoot>/herdr-tools/prompts`, index.ts); absent without a cache root. Every test passes a temporary one — the real `~` is never written. */
	promptsDir?: string;
	/** How long the setup may take before everything is undone (R-59d; tests shorten it). */
	setupTimeoutMs?: number;
	/** The clock the setup's output wait runs on (NUT-57: it polls); tests inject one so nothing really sleeps. */
	setupClock?: Pick<RunDeps, "now" | "sleep" | "pollMs">;
}

export interface LaunchResult {
	name: string;
	paneId: string;
	tabId: string;
	workspaceId: string;
	cwd: string;
	/** R2: herdr refused the prompt with `agent_blocked` — nothing was sent, the agent stays (it waits for a human). */
	blocked: boolean;
	/** #59: a worktree launch — the branch (the agent's name, no prefix). */
	branch?: string;
	/** #59: the setup that ran before the agent, or "none" (asked, or no known lockfile). */
	setup?: string;
	/** NUT-199: the role applied at launch, when one was asked. */
	profile?: string;
	/** NUT-234: the agent on whose checkout the launch works — the live one whose cwd is the launch's, in a LINKED worktree; the tab opened in ITS workspace and the result says so. Absent: the launcher's workspace, a split, a workspace of its own, a worktree or a shared one. */
	inWorkspaceOf?: { name?: string; paneId: string };
	/** What was asked and did not apply: `topology` passed with a worktree, a `label` with one… */
	note?: string;
	text: string;
}

/** #59: where the worktree lives and what installs in it. */
interface WorktreePlan {
	repo: Repo;
	base: string;
	/** The one line to run in the worktree's pane; undefined → no setup (`none` says which way). */
	setup: LaunchSetup;
}

/** NUT-149: the agent joins the worktree of a live launch of this session — a tab in its workspace, no worktree, no setup of its own. */
interface SharedWorktree {
	/** The joined worktree's checkout: git's toplevel when found through `cwd`, the owner's record otherwise (joined by name: no git was asked). */
	cwd: string;
	/** The live worktree launch that owns the worktree (its record: workspace, branch). */
	owner: LaunchRecord;
	/** NUT-149: joined by name — the `name` (or the task's slug) that equals the owner's branch. The key names the feature and the owner's agent usually lives under it: the agent takes the first free name on it, said in the note. */
	key?: string;
}

/** NUT-234: the live agent that owns the checkout a launch works on — the one whose cwd is the launch's — and the workspace its pane is in. */
export interface CheckoutOwner {
	/** Its name in herdr (absent for an unnamed agent: the pane id then says who). */
	name?: string;
	paneId: string;
	/** Its pane's workspace: where a launch on its checkout opens its tab. */
	workspaceId: string;
}

interface LaunchPlan {
	/** The final task text ("" = none). */
	task: string;
	name: string | undefined;
	cwd: string;
	topology: Topology;
	/** `topology` was passed (and may be ignored with a worktree — said only then). */
	topologyGiven: boolean;
	kind: string;
	piArgs: string[];
	/** The child has this extension (any kind pi without an explicit `extensions` list: injected with `false`, or inherited from the user's settings with `true` — R1; D1: with a list, only when it names this very file): the task gets the trailer. */
	carriesSelf: boolean;
	worktree: boolean | undefined;
	/** #92: `timeout` in ms; `undefined` = no clock. */
	timeoutMs: number | undefined;
	/** #92: the `timeout` as given, for the trailer; `undefined` = none. */
	timeout: string | undefined;
	/** #92: `close` asked. */
	close: boolean;
	/** D24a: the label asked, trimmed; `undefined` = the agent's name. */
	label: string | undefined;
	setupCommand: string | undefined;
	/** NUT-187: the appended system prompt as a text, to be written to a file the child reads; `undefined` without one, or when the user gave a path that exists (their own file, passed as it came). */
	promptText: string | undefined;
	/** NUT-199: the role applied — its name and the sentence the result says about it; `undefined` without one. */
	profile: { name: string; summary: string } | undefined;
	/** NUT-237: the id pi is opened with (`--session-id`), on the record so a revive resumes it; never with a kind ≠ pi. */
	sessionId: string | undefined;
}

/**
 * NUT-237: what `herdr_revive` fixes on a launch — the argv of the dead run (the session flag swapped), the workspace its
 * tab opens in (the record's), the line in front of the task and the session id the new record carries.
 */
export interface LaunchOverride {
	piArgs: string[];
	workspaceId: string;
	/** The line in front of the task ("" without one). */
	frame: string;
	sessionId: string | undefined;
	/** A revived builder: its worktree's branch, base and main checkout from the dead record — the new record carries them, so `herdr_close` runs D7; a failed revive never removes them. */
	worktree?: { branch: string; base: string; mainCheckout: string | undefined };
	/** NUT-237: whether the dead run's child carried this extension (on the record) — the argv alone cannot tell: `extensions: false` claims the trailer even when the file is absent, so no `-e` names it. */
	carriesSelf: boolean;
	/** NUT-245: a revive whose record's pane is still in herdr — the agent starts there; nothing is created, and a rollback closes nothing of it. */
	reusePane?: { paneId: string; tabId: string; workspaceId: string };
}

/** NUT-237: the argv with the session flag replaced — `--session <id>` resumes, `--session-id <id>` opens or creates; `undefined` strips both. */
export function withSessionArg(args: readonly string[], flag: "--session" | "--session-id" | undefined, id: string | undefined): string[] {
	const kept: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--session" || args[i] === "--session-id") {
			i++;
			continue;
		}
		kept.push(args[i]);
	}
	// First in the argv; the tests that pin the other flags strip the session flag wherever it sits (`withoutSession`).
	return flag !== undefined && id !== undefined ? [flag, id, ...kept] : kept;
}

/**
 * What undid a launch (R-59a). The setup failed → the agent was never started, so the checkout holds
 * only the setup's leftovers and the undo forces its removal. The agent did not come up after a good
 * setup → the undo is conservative (no force): the agent may already have written to the checkout, and a
 * checkout the setup left dirty is refused — the error carries the by-hand commands. A discriminated
 * union, not a flag: the two are never confused.
 */
type LaunchFailure = { kind: "setup"; cause: unknown } | { kind: "start"; cause: unknown };

/** Everything checked before any side effect: a bad input never reaches herdr. */
function planLaunch(args: LaunchArgs, env: LaunchEnv, tool: string, override?: LaunchOverride): LaunchPlan {
	const kind = parseKind(args.kind, tool);
	assertNoPiFlags(args, kind, tool);
	const topologyGiven = args.topology !== undefined && args.topology.trim() !== "";
	const topology = topologyGiven ? parseTopology(args.topology ?? "", tool) : LAUNCH_DEFAULT_TOPOLOGY;
	if (topology === "tab" && !env.env.HERDR_WORKSPACE_ID) {
		// The default is a tab (D28): the tab branch says `no herdr` before the missing anchor — outside herdr the anchor is missing like everything else.
		assertHerdrEnv(env.env);
		throw HerdrToolsError.validation(`${tool} topology tab`, "HERDR_WORKSPACE_ID absent — the tab cannot be anchored to this session's workspace");
	}
	if (topology === "pane" && !env.env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation(`${tool} topology pane`, "HERDR_PANE_ID absent — the pane to split is unknown");
	}
	const cwd = (args.cwd ?? "").trim() || env.cwd;
	assertDirectory(cwd, tool);
	// NUT-199: the role's file is read on this call — a blank name, a missing file or a malformed one is a refusal before anything else.
	const profile = args.profile === undefined ? undefined : readProfile(parseProfileName(args.profile, tool), env.agentDir, tool);
	// NUT-196: the profile is the base and the call's explicit fields sit on top — composed once, for the flags and for the result.
	// NUT-247: an `appendSystemPrompt` that names an existing regular file is read here — the guarded read of `taskRef` (at most 64 KiB, readable
	// UTF-8) — before anything is created, with or without a role; with one the text goes after the body, without one the path travels as it came.
	const promptFileText = args.appendSystemPrompt === undefined ? undefined : readPromptFile(args.appendSystemPrompt, cwd, `${tool} appendSystemPrompt`);
	const composed = profile === undefined ? undefined : composeProfile(profile, profileCall(args, promptFileText), tool);
	// The builtin defaults (#65: no config file) — `false` for the three switches; with a role, its profile is the base (profiles.ts).
	const flags = piFlagsInput(args, composed);
	const piFlags =
		kind === DEFAULT_KIND
			? buildPiArgs(flags, { agentDir: env.agentDir, home: env.env.HOME, cwd: env.cwd, selfExtension: env.selfExtension, tool })
			: { args: [], carriesSelf: false };
	// NUT-48: the model the child starts with — the call's, else the role's — resolved through pi's registry before any pane or worktree exists: an unknown provider makes pi exit at start, and the launch would answer «launched» over an agent already gone.
	const model = composed?.model ?? (typeof args.model === "string" && args.model.trim() !== "" ? args.model : undefined);
	if (model !== undefined) {
		// The role's model names its file; the call's is the call's.
		const fromRole = composed !== undefined && (typeof args.model !== "string" || args.model.trim() === "");
		assertKnownModel(model, env.modelRegistry, fromRole ? `${tool} profile` : `${tool} model`, fromRole ? join(env.agentDir, "profiles", `${profile!.name}.md`) : undefined);
	}
	const generated = kind === DEFAULT_KIND ? randomUUID() : undefined;
	// NUT-237: every pi child opens a session of its own (`--session-id <uuid>`), on the record for a revive; a revive passes the dead run's argv, its session flag swapped.
	const piArgs = override ? override.piArgs : withSessionArg(piFlags.args, generated !== undefined ? "--session-id" : undefined, generated);
	const sessionId = override ? override.sessionId : generated;
	// NUT-187: every prompt text goes through a file — herdr refuses a multi-line `--append-system-prompt` argument in a worktree pane ("cannot be encoded safely for the target shell"), and pi reads a path as the file's content. A path that exists is the user's own file: it travels as it came and is never touched.
	const appended = composed?.appendSystemPrompt ?? args.appendSystemPrompt;
	const promptText = kind === DEFAULT_KIND && appended !== undefined && !promptIsFile(appended, cwd) ? appended : undefined;
	// R1: with `extensions: true` nothing is injected, but the child inherits this package from the user's settings: it has the tools all the same.
	// D1 (NUT-63): with an explicit list the list is the whole truth — nothing of ours is appended behind it; the child carries this extension
	// only when the list names this very file, and only then does the task get the mailbox trailer (otherwise the child has no trailer to answer through).
	// NUT-237: a revive carries no flags object — the dead run's answer is on its record (`carriesSelf`, what its launch computed); the argv alone cannot tell it.
	const carriesSelf = override ? override.carriesSelf : piFlags.carriesSelf;
	const task = hasTask(args) ? effectiveTask(args, { cwd: env.cwd, home: env.env.HOME }, tool) : "";
	const name = args.name === undefined || args.name.trim() === "" ? undefined : assertValidName(args.name.trim(), `${tool} name "${args.name.trim()}"`);
	const timeoutMs = args.timeout === undefined ? undefined : parseLaunchTimeout(args.timeout, tool);
	const label = args.label === undefined || args.label.trim() === "" ? undefined : args.label.trim();
	return {
		task,
		name,
		cwd,
		topology,
		topologyGiven,
		kind,
		piArgs,
		carriesSelf,
		worktree: args.worktree,
		setupCommand: args.setupCommand,
		timeoutMs,
		timeout: args.timeout,
		close: args.close === true,
		label,
		promptText,
		profile: profile !== undefined && composed !== undefined ? { name: profile.name, summary: profileSummary(profile, composed) } : undefined,
		sessionId,
	};
}

/** `profile` as the tool receives it: a role name; blank or not a string is refused. */
function parseProfileName(value: unknown, tool: string): string {
	if (typeof value === "string" && value.trim() !== "") return value.trim();
	throw HerdrToolsError.validation(`${tool} profile`, `a role name is expected (received ${peek(value)})`);
}

/**
 * What a call passes on top of a role: the pi-flag fields `composeProfile` checks against the profile. An explicit
 * `appendSystemPrompt` that is an existing file (pi's own rule for the flag, NUT-187) arrives as its text (`readPromptFile`,
 * NUT-247): with a role the call's prompt goes AFTER the body and the flag travels once, so it is the file's text that goes
 * there — not its path.
 */
function profileCall(args: LaunchArgs, fileText: string | undefined): Parameters<typeof composeProfile>[1] {
	return { skills: args.skills, extensions: args.extensions, tools: args.tools, tier: args.tier, thinking: args.thinking, model: args.model, appendSystemPrompt: fileText ?? args.appendSystemPrompt };
}

/** NUT-247: the text of an `appendSystemPrompt` that names an existing regular file (absolute, or from the child's cwd), through the guarded read of `taskRef` (`readTaskFile`: at most 64 KiB, readable UTF-8 — refused as `what`, naming the path); undefined when it is text or no regular file. */
function readPromptFile(value: string, cwd: string, what: string): string | undefined {
	const path = isAbsolute(value) ? value : resolve(cwd, value);
	try {
		if (!statSync(path).isFile()) return undefined;
	} catch {
		return undefined;
	}
	try {
		return readTaskFile(path, what, "pass the essentials in the prompt");
	} catch (err) {
		if (err instanceof HerdrToolsError) throw err;
		throw HerdrToolsError.validation(what, `unreadable (${path}): ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * The pi flags of the launch: the call's own (the builtin defaults for the three switches), or — with a role —
 * the composed profile (NUT-196: the lists only narrow, the level is the profile's, the model overrides, the
 * explicit prompt goes after the body). `contextFiles` is never the profile's: the call's, default false.
 */
function piFlagsInput(args: LaunchArgs, composed: ComposedProfile | undefined): PiFlagsInput {
	if (composed === undefined) {
		return { ...defaultPiFlags(), skills: args.skills ?? false, extensions: args.extensions ?? false, appendSystemPrompt: args.appendSystemPrompt, tier: args.tier, model: args.model, thinking: args.thinking, tools: args.tools };
	}
	// `all` is the inherit marker of a role file; the flag builder's is `true`.
	const inherit = (v: typeof INHERIT_ALL | string[]): true | string[] => (v === INHERIT_ALL ? true : v);
	return { ...composed, skills: inherit(composed.skills), extensions: inherit(composed.extensions), contextFiles: args.contextFiles ?? false, tiers: defaultPiFlags().tiers };
}

/** NUT-187: pi's own rule for `--append-system-prompt` (its resource loader) — a path that exists is read as a file, judged from the CHILD's cwd: absolute, or relative to it. Anything else is text. */
function promptIsFile(value: string, cwd: string): boolean {
	return existsSync(isAbsolute(value) ? value : resolve(cwd, value));
}

/** NUT-187: the dir before anything is created — one that cannot be created fails the launch here, with nothing to undo. */
function ensurePromptsDir(dir: string, tool: string): void {
	try {
		mkdirSync(dir, { recursive: true });
	} catch (cause) {
		throw HerdrToolsError.validation(`${tool} appendSystemPrompt`, `the prompts directory ${dir} cannot be created (${cause instanceof Error && "code" in cause ? String(cause.code) : String(cause)})`);
	}
}

/** NUT-237: the builtin pi flags of a record older than this (no argv stored) — what a plain launch passes with every switch off (#65: no config file). */
export function defaultPiFlags(): PiFlagsInput {
	return { skills: false, extensions: false, contextFiles: false, tiers: effectiveTiers() };
}

/** #92: a given `timeout` is a duration or the shared refusal (the forms, and what was received); nothing is created before it is checked. */
export function parseLaunchTimeout(raw: string, tool: string): number {
	const ms = parseDuration(raw);
	if (ms === undefined) throw durationError(`${tool} timeout`, raw);
	return ms;
}

/** The three topologies, named like every other refused value. */
function parseTopology(value: string, tool: string): Topology {
	const t = value.trim();
	if (!isTopology(t)) throw HerdrToolsError.validation(`${tool} topology "${t}"`, `must be one of ${TOPOLOGIES.join("|")}`);
	return t as Topology;
}

/** Where a launch lives: a tab, a pane or a workspace (`isTopology`, herdr-types.ts). */

/** The default kind of an agent: pi, the only one whose CLI flags the shared params carry. */
const DEFAULT_KIND = "pi";

/** Params that become flags of the pi CLI (spec §4.2, built in #39): refused with kind ≠ pi. */
const PI_FLAG_KEYS = ["skills", "extensions", "contextFiles", "appendSystemPrompt", "tier", "model", "thinking", "tools", "profile"] as const;

function parseKind(value: unknown, what: string): string {
	if (value === undefined || value === "") return DEFAULT_KIND;
	if (typeof value !== "string") throw HerdrToolsError.validation(`${what} kind`, `must be an agent name (received ${JSON.stringify(value)})`);
	return value.trim() || DEFAULT_KIND;
}

function assertNoPiFlags(args: Partial<Record<(typeof PI_FLAG_KEYS)[number], unknown>>, kind: string, what: string): void {
	const present = PI_FLAG_KEYS.filter((key) => args[key] !== undefined);
	if (present.length === 0) return;
	if (kind !== DEFAULT_KIND) {
		throw HerdrToolsError.validation(
			`${what} ${present.join("/")}`,
			`only apply to kind "pi" (asked: "${kind}"): they are flags of the pi CLI. Remove those params or use kind pi`,
		);
	}
}

function hasTask(args: LaunchArgs): boolean {
	return (args.task?.trim() ?? "") !== "" || (args.taskRef?.trim() ?? "") !== "";
}

/** The live names a new agent must not take: herdr's agents and what this session launched. */
function liveNames(agents: AgentInfo[], env: LaunchEnv): Set<string> {
	const taken = new Set<string>();
	for (const a of agents) if (a.name) taken.add(a.name);
	for (const r of env.launches.live()) taken.add(r.name);
	return taken;
}

/**
 * NUT-234: the live agent on whose checkout a launch works — the live one whose `cwd` is the launch's (both normalized: the real
 * path, no trailing slash), never this session's own pane. Two of them — a builder and a second reviewer on one checkout — → the first in pane order.
 */
export function resolveCheckoutOwner(snapshot: SessionSnapshot, cwd: string, ownPaneId: string): CheckoutOwner | undefined {
	const byPane = new Map(snapshot.agents.map((a) => [a.pane_id, a] as const));
	for (const pane of snapshot.panes) {
		if (pane.pane_id === ownPaneId) continue;
		const agent = byPane.get(pane.pane_id);
		if (agent?.cwd && sameCheckout(noSlash(agent.cwd), noSlash(cwd))) return { paneId: agent.pane_id, workspaceId: pane.workspace_id, ...(agent.name ? { name: agent.name } : {}) };
	}
	return undefined;
}

/** NUT-234: whose workspace a launch without `topology` opens its tab in. */
const IN_LAUNCHER = { kind: "launcher" } as const;
type Placement = { kind: "builder"; agent: CheckoutOwner } | typeof IN_LAUNCHER;

/**
 * NUT-234: whose workspace a launch without `topology` opens its tab in. The workspace is decided by who owns the code:
 * a cwd that is a LINKED worktree where a live agent works is that agent's (the builder's) checkout → its workspace, named;
 * a MAIN checkout where a live agent works is nobody's → the launcher's, said. Anything else → the default tab, unsaid.
 * Git is asked only once a live agent is seen in the cwd (NUT-179: without one, never).
 */
async function resolveInWorkspaceOf(snapshot: SessionSnapshot, cwd: string, ownPaneId: string, env: LaunchEnv): Promise<Placement | undefined> {
	const owner = resolveCheckoutOwner(snapshot, cwd, ownPaneId);
	if (owner === undefined) return undefined;
	const repo = await findRepoRoot(env.git, cwd);
	return repo !== undefined && isLinkedWorktree(repo) ? { kind: "builder", agent: owner } : IN_LAUNCHER;
}

interface NameCommand {
	plan: LaunchPlan;
	snapshot: SessionSnapshot;
	env: LaunchEnv;
	tool: string;
}

/** The name of the launch: a worktree's convention, a revive's own (NUT-245: it replaces the settled agent in its pane, so the name is not «taken»), a shared checkout's, else explicit or slugged. */
async function nameOf(ctx: { plan: LaunchPlan; snapshot: SessionSnapshot; env: LaunchEnv; tool: string; wt?: WorktreePlan; shared?: SharedWorktree; override?: LaunchOverride }): Promise<string> {
	const { plan, snapshot, env, tool, wt, shared, override } = ctx;
	if (wt) return resolveWorktreeName({ plan, snapshot, env, tool, wt });
	// NUT-245: a revive in the dead pane keeps its name — a settled agent there is the one it replaces (revive() refused any other holder).
	if (override?.reusePane) return plan.name ?? LAUNCH_DEFAULT_NAME;
	if (shared?.key !== undefined) return freeName(shared.key, liveNames(snapshot.agents, env), `${tool} name "${shared.key}"`);
	return resolveName({ plan, snapshot, env, tool });
}

/** Explicit: validated, and a collision is an error with the `-2` suggestion. Default: slug of the task (or `pi`), then `-2`..`-99`. */
function resolveName({ plan, snapshot, env, tool }: NameCommand): string {
	const taken = liveNames(snapshot.agents, env);
	if (plan.name !== undefined) {
		if (taken.has(plan.name)) throw HerdrToolsError.validation(`${tool} name "${plan.name}"`, `a live agent with that name already exists; try "${withSuffix(plan.name, "-2")}"`);
		return plan.name;
	}
	const base = slugify(plan.task) || LAUNCH_DEFAULT_NAME;
	return freeName(base, taken, `${tool} name "${base}"`);
}

/**
 * #59: a worktree's name names four things at once — the branch, the directory, the label and
 * the agent — so a name is free only when none of them is taken (live agents, an existing branch,
 * a directory left behind): the next `-2`..`-99` is taken for all four together.
 */
interface WorktreeNameCommand extends NameCommand {
	wt: WorktreePlan;
}

async function resolveWorktreeName({ plan, snapshot, env, tool, wt }: WorktreeNameCommand): Promise<string> {
	const taken = liveNames(snapshot.agents, env);
	const free = async (candidate: string): Promise<boolean> => !(await branchExists(env.git, wt.repo.root, candidate)) && !worktreeDirExists(conventionWorktreePathFor(wt.repo.name, candidate));
	if (plan.name !== undefined) {
		const what = `${tool} name "${plan.name}"`;
		if (taken.has(plan.name)) throw HerdrToolsError.validation(what, `a live agent with that name already exists; try "${withSuffix(plan.name, "-2")}"`);
		if (!(await free(plan.name))) throw HerdrToolsError.validation(what, `a branch or a worktree directory with that name already exists; try "${withSuffix(plan.name, "-2")}"`);
		return plan.name;
	}
	const base = slugify(plan.task) || LAUNCH_DEFAULT_NAME;
	for (const candidate of [base, ...suffixCandidates(base)]) {
		if (!taken.has(candidate) && (await free(candidate))) return candidate;
	}
	throw HerdrToolsError.validation(`${tool} name "${base}"`, "no free name left after 98 collisions (agents, branches or directories); pass an explicit `name`");
}

/**
 * R-59b: `worktree: true` outside a repo is a validation error, before anything is created. NUT-179 (D7 of the decision log: the presets
 * are the rule, a raw launch the exception): the worktree comes only when the call says so — `worktree: true`, or a preset that carries it
 * (the `worker`) — and without it git is never asked: a normal launch, nothing said (the note about a cwd outside a repo went with the
 * default: no call can produce it any more, ruling of 2026-12-29 on NUT-179). A setup without a worktree is an error too: running it in
 * the real directory is an effect nobody asked for. A `cwd` that is itself a linked
 * worktree is refused with the fix (#94): herdr would refuse it later, after the topology was opened — unless
 * this session launched that worktree and its record is live: then the agent joins it (NUT-149, one workspace
 * per feature; probe: `docs/probe-149.md`). NUT-149: the join also comes by NAME, from wherever the launch is —
 * a `name` (or the task's slug) that is the branch of a live launch joins that worktree before any git is asked:
 * never a second worktree, never a `-2` on the branch (`worktree: false`, or no key, is a normal launch, never a join).
 */
async function resolveWorktree(plan: LaunchPlan, env: LaunchEnv, tool: string): Promise<{ worktree?: WorktreePlan; shared?: SharedWorktree }> {
	if (plan.worktree !== true) {
		if (plan.setupCommand !== undefined) {
			throw HerdrToolsError.validation(`${tool} setupCommand ${JSON.stringify(plan.setupCommand)}`, "only applies with a worktree (pass worktree:true to launch in one)");
		}
		return {};
	}
	// NUT-149: one workspace per feature — the name asked (explicit, or the task's slug) is the branch of a live launch of this session: join its worktree, wherever this launch comes from (the main checkout included).
	const key = plan.name ?? (slugify(plan.task) || LAUNCH_DEFAULT_NAME);
	const byName = env.launches.live().find((r) => r.branch === key && r.targetId !== "");
	if (byName !== undefined) return { shared: { cwd: byName.cwd, owner: byName, key } };
	const repo = await findRepoRoot(env.git, plan.cwd);
	if (repo === undefined) {
		throw HerdrToolsError.validation(`${tool} worktree`, `${plan.cwd} is not inside a git repo (worktree:true requires one); remove the flag for a normal launch`);
	}
	// herdr refuses to nest a worktree inside a linked one (`linked_worktree_source`, #94): said here, before anything is created.
	if (isLinkedWorktree(repo)) {
		// NUT-149: a worktree this session launched and still holds is joined, not recreated — herdr itself refuses a second checkout of the same branch (probe 1).
		const owner = env.launches.live().find((r) => r.branch !== undefined && r.targetId !== "" && sameCheckout(r.cwd, repo.root));
		if (owner !== undefined) return { shared: { cwd: repo.root, owner } };
		throw HerdrToolsError.validation(`${tool} worktree`, `${plan.cwd} is a linked worktree (${repo.root}) and herdr does not create a worktree from another (linked_worktree_source); launch from the main checkout (${repo.mainCheckout}) or pass worktree:false`);
	}
	const base = await defaultBranch(env.git, repo.root);
	return { worktree: { repo, base, setup: launchSetup(plan.setupCommand, repo.root) } };
}

/**
 * Starts the agent, prompts it and returns at once. A failed step undoes what the previous ones
 * created; the error names the step, herdr's reason and what was undone.
 */
/** `tool` signs every refusal of the launch: herdr_launch by default, herdr_agent when a preset is behind it (#93). */
export async function launch(client: HerdrClient, args: LaunchArgs, env: LaunchEnv, { tool = "herdr_launch", override }: { tool?: string; override?: LaunchOverride } = {}): Promise<LaunchResult> {
	const { name, created, plan, record, text, wt, inWorkspaceOf } = await launchWithoutPrompt({ client, args, env, tool, override });
	let blocked = false;
	if (text) {
		try {
			await promptWhenReady(client, { target: name, text, retryMs: env.promptRetryMs ?? PROMPT_RETRY_MS }, env.promptWaitMs ?? PROMPT_WAIT_MS);
		} catch (cause) {
			// R2: blocked when the prompt is submitted — nothing was sent; the agent waits for a human, so it is kept.
			if (!(cause instanceof HerdrMethodError && cause.code === AGENT_BLOCKED)) await rollbackLaunch({ client, env, record, failure: { kind: "start", cause }, tool });
			blocked = true;
		}
	}
	// #92: what the watcher seeds from — prompted means working from the start, its clock counting from the prompt; a kept blocked launch is not taken for working.
	env.launches.markPrompted(record, text !== "" && !blocked ? Date.now() : undefined);
	return launchResult(name, { record, plan, wt, created, blocked, inWorkspaceOf });
}

/** What a launch reserves while it holds the registry's turn (NUT-181): the name, its record and what follows from them. */
interface ReservedLaunch {
	record: LaunchRecord;
	wt?: WorktreePlan;
	shared?: SharedWorktree;
	snapshot: SessionSnapshot;
	inWorkspaceOf?: Placement;
}

/**
 * The repo is detected first (R-59b), when the worktree is asked: a `worktree:true` outside one never reaches herdr; then the
 * snapshot, the name and the record that reserves it. Runs whole inside `LaunchRegistry.oneAtATime`: nothing here must outlive
 * that turn awaited — a sibling launch resolves its name against the registry as this leaves it.
 */
async function reserveLaunch({ plan, client, env, tool = "herdr_launch", override }: Omit<LaunchCommand, "args"> & { plan: LaunchPlan }): Promise<ReservedLaunch> {
	const place = await resolveWorktree(plan, env, tool);
	const wt = place.worktree;
	const shared = place.shared;
	const snapshot = await client.snapshot();
	// NUT-235: a folder holds one workspace — a `topology: "workspace"` on a cwd a live workspace already sits in is refused
	// before anything is created (a worktree lives in a checkout of its own, never in a folder that exists).
	if (!wt && !shared && plan.topology === "workspace") refuseSecondWorkspace(snapshot, plan.cwd);
	const name = await nameOf({ plan, snapshot, env, tool, wt, shared, override });
	// A worktree always lives in a workspace of its own; an agent joining one lives in a tab of that workspace (NUT-149).
	// NUT-234: a normal launch with no `topology` opens a tab — in the workspace of the live agent that owns the cwd when
	// that cwd is a linked worktree (the builder's), else in the launcher's; never a split, never a workspace of its own.
	// An explicit `topology` wins.
	const inWorkspaceOf = wt || shared || plan.topologyGiven || override ? undefined : await resolveInWorkspaceOf(snapshot, plan.cwd, env.env.HERDR_PANE_ID ?? "", env);
	const topology: Topology = wt ? "workspace" : shared || inWorkspaceOf?.kind === "builder" || override ? "tab" : plan.topology;
	const cwd = wt ? conventionWorktreePathFor(wt.repo.name, name) : shared ? shared.cwd : plan.cwd;
	// The record is the watcher's source (#92): a prompted launch is followed, with its clock and its close — every launch is, so there is no flag.
	const record = env.launches.add({
		name,
		topology,
		cwd,
		...(wt ? { branch: name, base: wt.base, mainCheckout: wt.repo.mainCheckout } : {}),
		...(shared ? { sharedWith: shared.owner.name, note: sharedNote(shared, name) } : {}),
		createdAt: Date.now(),
		...(plan.kind !== DEFAULT_KIND ? { kind: plan.kind } : {}),
		// NUT-237: a revived builder keeps its worktree's branch — and its rollback keeps the worktree (only the pane it opened closes).
		...(override?.worktree ?? {}),
		...(override?.worktree ? { revived: true } : {}),
		...(override?.reusePane ? { reusedPane: true } : {}),
		timeoutMs: plan.timeoutMs,
		close: plan.close || undefined,
		// NUT-237: the session pi opens with, for a revive to resume; the argv is stored once it is final (below, after the prompt file).
		...(plan.sessionId !== undefined ? { sessionId: plan.sessionId } : {}),
	});
	return { record, snapshot, ...(wt ? { wt } : {}), ...(shared ? { shared } : {}), ...(inWorkspaceOf ? { inWorkspaceOf } : {}) };
}

/** A launch up to an interactive agent, before anything is submitted — the first half of `launchAgent`, which then prompts. */
interface PreparedLaunch {
	name: string;
	created: CreatedTopology;
	plan: LaunchPlan;
	/** The agent's cwd: the worktree's checkout when it launched in one (#59), else `plan.cwd`. */
	cwd: string;
	/** #59: the worktree it launched in (absent: a normal launch). */
	wt?: WorktreePlan;
	record: LaunchRecord;
	/** The task with the mailbox trailer when the child carries this extension ("" without a task). */
	text: string;
	/** NUT-234: whose workspace the tab opened in (absent: a split, a workspace of its own, a worktree or a shared one). */
	inWorkspaceOf?: Placement;
	/** NUT-237: present for a revive — the tab opens in the record's workspace, the dead run's argv is reused. */
	override?: LaunchOverride;
}

/**
 * The launch steps up to an interactive, un-prompted agent: validate → detect the repo → snapshot →
 * name → create the worktree or the topology → setup → start → wait. A failed step undoes what the
 * previous ones created. The session's record is taken when the name is resolved — before anything
 * is created — and that stretch runs one launch at a time (NUT-181), so a concurrent launch never takes the same name. Every launch prompts from here:
 * `herdr_launch`, and `herdr_agent`, which signs its refusals with its own `tool` (#93).
 */
export interface LaunchCommand {
	client: HerdrClient;
	args: LaunchArgs;
	env: LaunchEnv;
	tool?: string;
	/** NUT-237: a revive's fixed points (LaunchOverride); absent for a plain launch. */
	override?: LaunchOverride;
}

async function launchWithoutPrompt({ client, args, env, tool = "herdr_launch", override }: LaunchCommand): Promise<PreparedLaunch> {
	const plan = planLaunch(args, env, tool, override);
	// NUT-187: a prompt text needs its dir — the extension's, derived once in index.ts (`<cacheRoot>/herdr-tools/prompts`); without a cache root there is none, and the launch says so.
	// Created before anything else, so a cache that cannot hold it fails the launch with nothing to undo.
	const promptsDir = plan.promptText === undefined ? undefined : env.promptsDir;
	if (plan.promptText !== undefined && promptsDir === undefined) throw HerdrToolsError.validation(`${tool} appendSystemPrompt`, "no cache root (XDG_CACHE_HOME, else HOME/.cache) — nowhere to write the prompt file");
	if (promptsDir !== undefined) ensurePromptsDir(promptsDir, tool);
	// NUT-181: from the first awaited git call to the record that reserves the name, one launch at a time (LaunchRegistry.oneAtATime).
	// A refusal inside that turn leaves no record: nothing to clear.
	const reserved = await env.launches.oneAtATime(() => reserveLaunch({ plan, client, env, tool, override }));
	const { wt, shared, record, inWorkspaceOf } = reserved;
	const name = record.name;
	const snapshot = reserved.snapshot;
	const cwd = record.cwd;
	const topology = record.topology;
	let created: CreatedTopology;
	try {
		// NUT-245: a revive in the record's pane that is still there — no tab to create (its shell is the agent's).
		created = override?.reusePane ? override.reusePane : wt
			? await client.createWorktree({ cwd: wt.repo.root, branch: name, base: wt.base, path: cwd, label: name, trustRepository: true })
			: shared
				? await client.createTab({ cwd, label: plan.label ?? name, workspaceId: shared.owner.workspaceId })
				: override
					? await client.createTab({ cwd: plan.cwd, label: name, workspaceId: override.workspaceId })
					: inWorkspaceOf?.kind === "builder"
						? await client.createTab({ cwd: plan.cwd, label: plan.label ?? name, workspaceId: inWorkspaceOf.agent.workspaceId })
					: await createTopology(client, { cwd: plan.cwd, topology }, { name, env: env.env, label: plan.label, ...(topology === "pane" ? { ratio: BESIDE_RATIO } : {}) });
	} catch (cause) {
		// #69: the creation RAN but its answer cannot be parsed — a workspace / tab / pane may exist. Undo what the answer lets us locate.
		if (cause instanceof MalformedCreateError) await undoMalformedCreate({ client, env, record, cause, tool, repo: wt ? { before: snapshot, exclude: cause.ids.workspaceId ?? "", repoName: wt.repo.name, root: wt.repo.root } : undefined }); // always throws
		// Otherwise nothing was created — except (NUT-151) the workspace herdr opens for a repository it did not know, before the worktree's.
		// The record ends here whatever follows (nothing of the worktree exists).
		env.launches.markClosed(record);
		// NUT-151: the repository's workspace, if herdr opened one before failing — closed when nothing lives in it; throws herdr's error as it came otherwise.
		if (wt) await undoRepoWorkspaceOfFailedCreate({ client, record, before: snapshot, cause, repoName: wt.repo.name });
		// Nothing to undo — herdr's own error, as it came.
		throw cause;
	}
	env.launches.markCreated(record, created);
	// NUT-151 (D2): the workspace herdr opened for the repository, if any, for the cleanup to close while nothing lives in it.
	if (wt) await rememberRepoWorkspace({ client, launches: env.launches, record, before: snapshot, exclude: created.workspaceId, repoName: wt.repo.name });
	// NUT-187: the prompt text to its file — named by the pane, which exists from here — and the child gets the path (one code path: a text is always written, newline or not).
	// A write that fails leaves an agent that was never started: the undo is the setup's — nothing of an agent's is in the checkout.
	let piArgs = plan.piArgs;
	if (plan.promptText !== undefined) {
		if (promptsDir === undefined) throw new Error("internal: a prompt text without a prompts dir");
		const file = join(promptsDir, `${created.paneId}.txt`);
		try {
			writeFileSync(file, plan.promptText);
		} catch (cause) {
			// A write that fails mid-way (ENOSPC, EIO) leaves a partial file that no record knows: it goes before the undo.
			rmSync(file, { force: true });
			return rollbackLaunch({ client, env, record, failure: { kind: "setup", cause }, repoRoot: wt?.repo.root, tool });
		}
		env.launches.markPromptFile(record, file);
		piArgs = withPromptFile(plan.piArgs, file);
	}
	// NUT-237: the final argv on the record — what a revive reuses, its session flag swapped.
	env.launches.markPiArgs(record, piArgs, plan.carriesSelf);
	// D7: the dependency is installed in the checkout before any agent runs there (R-59a: a failed setup undoes everything and the agent never starts).
	const setup = wt?.setup;
	if (setup && "command" in setup) {
		try {
			await runSetup(client, env, { record, command: setup.command }, tool);
		} catch (cause) {
			return rollbackLaunch({ client, env, record, failure: { kind: "setup", cause }, repoRoot: wt.repo.root, tool });
		}
	}
	try {
		await startWhenPaneReady(client, { name, kind: plan.kind, paneId: created.paneId, args: piArgs, timeoutMs: AGENT_READY_WAIT_MS, retryMs: env.paneReadyRetryMs ?? PANE_READY_RETRY_MS }, env.paneReadyWaitMs ?? PANE_READY_WAIT_MS);
		await waitInteractive(client, { name, waitMs: env.readyWaitMs ?? AGENT_READY_WAIT_MS, pollMs: env.readyPollMs ?? READY_POLL_MS, tool });
		// The trailer names the orchestrator as herdr sees it now; ruling #40 as in v1: no pane of its own, no trailer.
		const self = orchestratorIdentity(snapshot, env.env);
		// NUT-237: a revive's line in front of the task — the frame that says the previous run stopped.
		const framed = override !== undefined && override.frame !== "" ? `${override.frame}\n${plan.task}` : plan.task;
		const text = plan.carriesSelf && self.paneId && plan.task ? `${framed}\n\n${launchTrailer(self)}` : framed;
		return { name, created, plan, cwd, record, text, ...(override ? { override } : {}), ...(wt ? { wt } : {}), ...(inWorkspaceOf ? { inWorkspaceOf } : {}) };
	} catch (cause) {
		return rollbackLaunch({ client, env, record, failure: { kind: "start", cause }, repoRoot: wt?.repo.root, tool }); // always throws: the error says what was undone
	}
}

/** NUT-149: where a shared-worktree agent went, as its record and its result say it — and the name it got, when the join's key was a live agent's. */
function sharedNote(shared: SharedWorktree, name: string): string {
	const { owner } = shared;
	const where = `in ${owner.name}'s workspace ${owner.workspaceId} (its worktree, branch ${owner.branch}): a tab of that workspace, without its own worktree or setup`;
	return shared.key !== undefined && name !== shared.key ? `${where}; name ${name}: "${shared.key}" is already a live agent` : where;
}

/** The result of a launch that came up: the record plus what the model reads. */
function launchResult(name: string, ctx: { record: LaunchRecord; plan: LaunchPlan; wt: WorktreePlan | undefined; created: CreatedTopology; blocked: boolean; inWorkspaceOf: Placement | undefined }): LaunchResult {
	const { record, plan, wt, created, blocked } = ctx;
	// The agent's cwd: the worktree herdr just created, else the record's (a normal launch: the plan's; NUT-149: the shared worktree's root).
	const cwd = hasWorktree(created) ? created.worktree.path : record.cwd;
	// Said only when `topology` was passed: a worktree always lives in a workspace of its own, a shared one in a tab of it (NUT-149).
	// With a worktree the launch lives in a workspace of its own, labelled with the agent's name (#59): a topology or a label asked here is said to be ignored, in one note.
	const shared = record.sharedWith !== undefined;
	const ignored = wt
		? [plan.topologyGiven ? "topology is ignored: the worktree lives in a herdr workspace of its own" : undefined, plan.label !== undefined ? "label is ignored: in a worktree the label is the agent's name" : undefined].filter((n): n is string => n !== undefined)
		: shared
			? [plan.topologyGiven ? "topology is ignored: the agent lives in a tab of the shared worktree's workspace" : undefined, plan.setupCommand !== undefined ? "setupCommand is ignored: the shared worktree already has its setup" : undefined].filter((n): n is string => n !== undefined)
			: [];
	const note = ignored.length > 0 ? [record.note ?? "", ...ignored].filter((n) => n !== "").join("; ") : record.note;
	const setup = wt ? ("command" in wt.setup ? wt.setup.command : "none") : undefined;
	const state = blocked ? "blocked" : plan.task ? "prompted" : "none";
	const { profile } = plan;
	return { name, ...created, cwd, blocked, ...(record.branch ? { branch: record.branch } : {}), ...(setup ? { setup } : {}), ...(profile ? { profile: profile.name } : {}), ...(ctx.inWorkspaceOf?.kind === "builder" ? { inWorkspaceOf: { paneId: ctx.inWorkspaceOf.agent.paneId, ...(ctx.inWorkspaceOf.agent.name ? { name: ctx.inWorkspaceOf.agent.name } : {}) } } : {}), ...(note ? { note } : {}), text: launchedText(name, { cwd, topology: record.topology, setup: wt?.setup, note, timeout: plan.timeout, close: plan.close, inWorkspaceOf: ctx.inWorkspaceOf, profile: profile?.summary }, created, state) };
}

/**
 * The setup in the worktree's root pane, through the `herdr_run` path: the command's last line decides
 * (timeout = undone). Throws the error the rollback quotes: why, then the END of the pane's output
 * (about `SETUP_OUTPUT_TAIL_CHARS`, one rule for v1 and the launch).
 */
async function runSetup(client: HerdrClient, env: LaunchEnv, ctx: { record: LaunchRecord; command: string }, tool: string): Promise<void> {
	const { record, command } = ctx;
	const timeoutMs = env.setupTimeoutMs ?? SETUP_TIMEOUT_MS;
	// A throwaway registry: `runCommand` writes to it only when it splits a pane of its own (run.ts), and the
	// setup always names the worktree's pane — so nothing is ever recorded, nothing needs closing by it.
	const result = await runCommand(
		client,
		{ command: setupCommandLine(command), pane: record.paneId, waitOutput: { regex: SETUP_SENTINEL_RE, timeoutMs, lines: SETUP_LINES } },
		{ env: env.env, cwd: record.cwd, owned: new OwnedRegistry(), ...env.setupClock },
	);
	const outcome = lastSetupOutcome(result.output);
	const output = `pane output:\n${setupOutputTail(result.output.join("\n"))}`;
	const why = result.timedOut || outcome === undefined ? `did not finish within ${formatDuration(timeoutMs)} (pane ${record.paneId})` : outcome === "FAIL" ? `failed (FAIL in pane ${record.paneId})` : undefined;
	if (why !== undefined) throw HerdrToolsError.validation(`${tool} setup ${JSON.stringify(command)}`, `${why}; ${output}`);
}

/**
 * Closes what the launch created and throws the error that says what was undone: the step's failure, then
 * the undo, both naming `topology id · name` (the model closes by name). A worktree goes with
 * `worktree.remove` — forced only when the agent was never started (`LaunchFailure.kind === "setup"`: the
 * checkout holds nothing but the setup's leftovers, often an untracked `node_modules`) — and then its branch
 * with `branch -d` (never `-D`: unmerged work stays, said). A workspace herdr no longer knows
 * (`workspace_not_found`) is already closed: the checkout that is still mounted goes by its path (NUT-244, the
 * `herdr_close` rule of NUT-243: `git worktree remove <path>`, unforced), then the branch. A refused removal is
 * the undo failing: the error names git's reason and the path form of the by-hand command, and the record stays
 * live — `herdr_close` still judges it. When herdr refuses the undo otherwise, the error names both, the
 * by-hand commands, and the record stays live — `herdr_close` still closes the workspace.
 */
interface RollbackCommand {
	client: HerdrClient;
	env: LaunchEnv;
	record: LaunchRecord;
	/** What failed, and so how far the undo goes (R-59a): a failed setup forces the worktree's removal, anything else is conservative. */
	failure: LaunchFailure;
	tool?: string;
	/** #59: the repo the worktree's branch lives in (the undo's `branch -d`); absent without a worktree. */
	repoRoot?: string;
}

/**
 * #69: the creating command ran on herdr's side but its answer cannot be parsed, so a workspace / tab / pane
 * may exist. The id of what was asked for (the workspace of a workspace launch, the tab of a tab launch, the pane
 * of a pane launch — never the workspace a tab or pane sits in: that one is this session's own) is the best
 * available locator when the answer carried it: the record takes it and the rollback closes by it like any
 * failed step. Without it nothing can be closed safely: the record stays live, without a location and with the
 * error in its note, so `herdr_close` resolves it by name. Either way the error names the step and what became of
 * the topology — the «ALSO failed to close» wording when the close fails too.
 */
async function undoMalformedCreate({ client, env, record, cause, repo, tool = "herdr_launch" }: { client: HerdrClient; env: LaunchEnv; record: LaunchRecord; cause: MalformedCreateError; repo?: { before: SessionSnapshot; exclude: string; repoName: string; root: string }; tool?: string }): Promise<never> {
	const ids = carried(cause);
	const targetId = targetFor(record.topology, ids);
	if (targetId !== "") {
		env.launches.markCreated(record, ids);
		// NUT-151: a worktree's rollback closes the repository's workspace too — its id is learned here like after a parsed creation.
		if (repo) await rememberRepoWorkspace({ client, launches: env.launches, record, ...repo });
		// The worktree's rollback deletes its branch from the repository's root (the checkout goes first, as in any worktree rollback).
		return rollbackLaunch({ client, env, record, failure: { kind: "start", cause }, repoRoot: repo?.root, tool }); // always throws: the error says what was undone
	}
	// NUT-151: unlocated — the repository's workspace (if herdr opened one) stays: herdr_close resolves by the AGENT's label, never the repo's, and without the agent's record nothing finds that workspace again. A human closes it.
	const where = `${record.topology} · ${record.name}`;
	const why = withoutPrefix(cause);
	env.launches.markUnlocated(record, why);
	// m1: a workspace or tab carries the agent's name as its label (herdr_close resolves it; D24a: or the label asked); a split pane carries none — closed by hand, by its id.
	const byHand = record.topology === "pane" ? "close it by hand: herdr_status + herdr_close with force:true by its id" : "close it with herdr_close";
	throw HerdrToolsError.validation(`herdr_launch rollback (${where})`, `${why}; ${where} NOT closed: the answer carried no id and it may still be in herdr — it is still this session's; ${byHand}`);
}

/**
 * NUT-151: the workspace herdr opened for the REPOSITORY — present after `worktree.create` and not before, never
 * `exclude` (the worktree's own), and ALWAYS labelled like the repo (the live server labels it so): a fresh workspace
 * under another label is not recognized, and the repo workspace — if it is one — stays. Undefined when none matches.
 */
function repoWorkspaceOf(ctx: { before: SessionSnapshot; after: SessionSnapshot; exclude?: string; repoName: string }): string | undefined {
	const known = new Set(ctx.before.workspaces.map((w) => w.workspace_id));
	const fresh = ctx.after.workspaces.filter((w) => !known.has(w.workspace_id) && w.workspace_id !== ctx.exclude);
	return fresh.find((w) => w.label === ctx.repoName)?.workspace_id;
}

/** NUT-151: after a worktree was created, the repo workspace (if herdr opened one) goes on the record; a refused snapshot leaves it undefined and nothing else happens. */
async function rememberRepoWorkspace(ctx: { client: HerdrClient; launches: Pick<LaunchRegistry, "markRepoWorkspace">; record: LaunchRecord; before: SessionSnapshot; exclude: string; repoName: string }): Promise<void> {
	let after: SessionSnapshot;
	try {
		after = await ctx.client.snapshot();
	} catch {
		return;
	}
	const id = repoWorkspaceOf({ ...ctx, after });
	if (id !== undefined) ctx.launches.markRepoWorkspace(ctx.record, id);
}

/**
 * NUT-151: `worktree.create` failed after herdr opened the workspace for the repository (it opens that one first): the
 * undo closes it if nothing lives in it and the error says so; with no new workspace, a refused snapshot or nothing to
 * close, herdr's error travels as it came.
 */
async function undoRepoWorkspaceOfFailedCreate(ctx: { client: HerdrClient; record: LaunchRecord; before: SessionSnapshot; cause: unknown; repoName: string }): Promise<never> {
	const { client, record, cause } = ctx;
	let after: SessionSnapshot;
	try {
		after = await client.snapshot();
	} catch {
		throw cause;
	}
	const repoWorkspaceId = repoWorkspaceOf({ ...ctx, after });
	if (repoWorkspaceId === undefined) throw cause;
	const note = await closeEmptyWorkspace(client, repoWorkspaceId);
	if (note === "") throw cause;
	throw HerdrToolsError.validation(`herdr_launch rollback (workspace · ${record.name})`, `${withoutPrefix(cause)}${note}`);
}

async function rollbackLaunch({ client, env, record, failure, tool = "herdr_launch", repoRoot }: RollbackCommand): Promise<never> {
	const where = `${record.topology} ${record.targetId} · ${record.name}`;
	let undone: string;
	// NUT-244: the workspace is gone already — the by-hand command is then git's, by the checkout's path.
	let gone: string | undefined;
	// NUT-244: the by-hand remedy names the removal that exists — git's by the path once the workspace is gone, both while it may still be there.
	const byHand = record.branch ? (remove: string): string => `by hand: ${remove} and git branch -d ${record.branch}` : (): string => "close it with herdr_close";
	try {
		if (record.branch && !record.revived) {
			try {
				await client.removeWorktree(record.workspaceId, { force: failure.kind === "setup" });
			} catch (err) {
				if (!(err instanceof HerdrMethodError && err.code === "workspace_not_found")) throw err;
				gone = record.workspaceId;
			}
			let byPath = false;
			// NUT-244: nothing in herdr to remove the checkout that is still mounted — git does, by its path (unforced, as the close does since NUT-243).
			if (gone !== undefined && existsSync(record.cwd)) {
				const main = repoRoot ?? record.mainCheckout ?? (await mainCheckoutOf(env.git, record.cwd));
				const removed = main !== undefined ? await removeWorktreeByPath(env.git, main, record.cwd) : { removed: false, reason: NO_MAIN_CHECKOUT };
				if (!removed.removed) throw new Error(`workspace ${gone} no longer exists and git refused the removal of the checkout by its path: ${removed.reason}`);
				byPath = true;
			}
			const branch = await deleteBranch(env.git, repoRoot ?? record.cwd, record.branch);
			const branchNote = branch.deleted ? `branch ${record.branch} deleted` : `branch ${record.branch} kept: ${branch.reason}`;
			// D2 (NUT-151): the repo workspace, if herdr opened one — closed only while nothing lives in it (a note either way; never fails the undo).
			const emptied = record.repoWorkspaceId !== undefined ? await closeEmptyWorkspace(client, record.repoWorkspaceId) : "";
			undone = gone ? `workspace ${gone} no longer existed and the checkout ${byPath ? "was removed by its path" : "is gone already"}; ${branchNote}${emptied}, ${where} closed` : `worktree ${record.name} removed (${branchNote})${emptied}, ${where} closed`;
		} else if (record.reusedPane) {
			// NUT-245: the pane existed before the launch — a revive closes nothing, not even on a failure.
			undone = `${where} kept: its pane is not this launch's`;
		} else {
			await closeTopology(client, record);
			undone = `${where} closed`;
		}
		env.launches.markClosed(record);
	} catch (closeErr) {
		const byHandText = byHand(gone !== undefined ? `git worktree remove --force ${record.cwd}` : `herdr worktree remove --force --workspace ${record.workspaceId} (or git worktree remove --force ${record.cwd} if that workspace no longer exists)`);
		undone = `${where} ALSO failed to close: ${withoutPrefix(closeErr)} — it is still this session's; ${byHandText}`;
	}
	throw HerdrToolsError.validation(`${tool} rollback (${where})`, `${withoutPrefix(failure.cause)}; ${undone}`);
}

/** What became of the launch: no task (idle), prompted (the watcher tells its settle, #92), or kept blocked (R2). */
function launchedText(
	name: string,
	plan: { cwd: string; topology: Topology; setup: LaunchSetup | undefined; note: string | undefined; timeout: string | undefined; close: boolean; inWorkspaceOf: Placement | undefined; profile: string | undefined },
	created: CreatedTopology,
	state: "none" | "prompted" | "blocked",
): string {
	// NUT-234: the tab says whose workspace it opened in — the builder's (the result's `inWorkspaceOf` names it) or the launcher's.
	const whose = plan.inWorkspaceOf?.kind === "builder" ? " (the builder's)" : plan.inWorkspaceOf?.kind === "launcher" ? " (the launcher's)" : "";
	const where =
		plan.topology === "workspace"
			? `workspace ${created.workspaceId} "${name}" · tab ${created.tabId}`
			: plan.topology === "tab"
				? `tab ${created.tabId} in workspace ${created.workspaceId}${whose}`
				: `pane ${created.paneId} beside yours`;
	const setup = setupText(plan.setup);
	// NUT-199: a role applied at launch says so — what it fixed for the child.
	const head = `Launched ${name} in ${created.paneId} (${where} · cwd ${plan.cwd}).${plan.profile ? ` ${plan.profile}` : ""}${setup ? ` ${setup}` : ""}${plan.note ? ` ${plan.note}.` : ""}`;
	if (state === "blocked") {
		return `${head} WARNING: the task was NOT sent — herdr refused it with agent_blocked: ${name} waits for a human's approval or input in ${created.paneId}. Decide there; once it is idle, pass it the task with herdr_send.`;
	}
	if (state === "none") {
		// The clock and the close hang off the prompt: without one, neither can ever act.
		const inert = plan.timeout !== undefined || plan.close ? " (timeout and close do nothing without a task: no clock, no close)" : "";
		return `${head} No task: it stays idle, ready for you to write to it (herdr_send) or for a human.${inert}`;
	}
	const timeout = plan.timeout === undefined ? "" : ` Timeout ${plan.timeout}: if it does not settle before, you get TIMEOUT and what was launched stays in herdr.`;
	const close = plan.close ? " close: on a clean settle (idle|done) only what was launched is closed (CLOSED); never on BLOCKED, GONE or TIMEOUT." : "";
	return `${head} Nothing waits here: the watcher tells you as soon as it settles (idle|done) — SETTLED <state> ${name} ${created.paneId}, with its last lines — and also with BLOCKED, GONE or TIMEOUT.${timeout}${close} Meanwhile: herdr_status, herdr_read; close it with herdr_close.`;
}

/** The setup's outcome in one sentence: ran OK, asked none, or nothing known to run (the union leaves no other case). */
function setupText(setup: LaunchSetup | undefined): string {
	if (setup === undefined) return "";
	if ("command" in setup) return `Setup "${setup.command}" finished OK before the start.`;
	return setup.none === "none" ? 'No setup: "none" asked.' : "No setup: no known lockfile.";
}
