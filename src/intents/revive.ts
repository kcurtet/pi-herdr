/**
 * `herdr_revive` (NUT-237): bring a dead builder back in its worktree, with its session and the watch re-armed.
 * Three situations on the record's pane (NUT-246): a live agent carrying the record's name, idle or done — it gets a NEW TURN in its
 * pane (the text typed to it, no start: the real server refuses a second agent under a live name); the pane without an agent (pi sitting on the
 * error, the shell where the agent died) — the agent starts there (NUT-245); the pane gone (closed by hand, herdr restarted, the record says
 * `gone`) — a new one. A live agent of another name on that id refuses.
 *
 * The record of `name` is the source — its cwd, workspace, prompt file, argv and session id — never a new
 * worktree. No pane is closed (NUT-245): the agent starts in the record's pane when herdr still has it, else in a new tab of
 * the record's workspace (the launcher's when that one is gone); cwd = the record's, started with the dead run's
 * argv — its session flag swapped: `--session <sessionId>` resumes the exact session (never guessed, never
 * `--continue`: two sessions can share a worktree), a fresh `--session-id` when the record has none or
 * `session: false` asks for a clean start. The text is submitted with one line in front, and the watcher follows
 * the new record like any launch's (its clock is the call's `timeout`, never the old record's).
 *
 * Refused before anything is typed: a name without a record, a record being closed (NUT-204), a checkout that is
 * gone (the worktree was removed at close: clean and merged — nothing to return to), an agent of that name still
 * working or blocked, another agent on the record's pane id (herdr renumbers ids).
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError } from "../errors.ts";
import { buildPiArgs } from "../piargs.ts";
import { defaultPiFlags, launch, type LaunchEnv, type LaunchOverride, type LaunchResult, parseLaunchTimeout, withSessionArg } from "./launch.ts";
import { assertValidName } from "./names.ts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { identityLabel, launchTrailer, orchestratorIdentity } from "./identity.ts";
import type { LaunchRecord, LaunchRegistry } from "../session/launches.ts";
import type { AgentInfo, PaneInfo } from "../herdr-types.ts";

export interface ReviveArgs {
	/** The dead agent's name — the record's; the revived agent keeps it. */
	name: string;
	/** What happened and where to continue: the orchestrator's text, submitted as the task. */
	text: string;
	/** The watcher's clock, as `herdr_launch`'s (a duration string); the old record's does not carry over. */
	timeout?: string;
	/** Default true: resume the record's session. `false`: a fresh session in the same checkout. */
	session?: boolean;
}

/** What the revive needs of the launch's environment: the registry (the record is the source), the pi dirs, the retries' seams. */
export type ReviveEnv = Pick<LaunchEnv, "env" | "cwd" | "launches" | "agentDir" | "selfExtension" | "promptsDir" | "promptRetryMs" | "promptWaitMs" | "paneReadyWaitMs" | "readyWaitMs" | "paneReadyRetryMs" | "readyPollMs" | "git">;

/** What the revive says beyond the launch's own result. */
export interface ReviveResult extends LaunchResult {
	/** The session the agent came back with: resumed, fresh (a record without one), fresh (asked). */
	session: { kind: "resumed" | "fresh"; id: string | undefined; note: string };
}

const ALIVE: ReadonlySet<string> = new Set(["working", "blocked"]);
/** NUT-246: the statuses a live agent is given a new turn under; `unknown` (pi sitting on the error) is the start branch's. */
const SETTLED: ReadonlySet<string> = new Set(["idle", "done"]);
const TOOL = "herdr_revive";

export async function revive(client: HerdrClient, args: ReviveArgs, env: ReviveEnv): Promise<ReviveResult> {
	const rawName = (args.name ?? "").trim();
	const name = assertValidName(rawName, `${TOOL} name "${rawName}"`);
	const text = (args.text ?? "").trim();
	if (text === "") throw HerdrToolsError.validation(`${TOOL} text`, "the text is required — it says what happened and where to continue (the agent's task)");
	const timeoutMs = args.timeout === undefined ? undefined : parseLaunchTimeout(args.timeout, TOOL);
	const rec = env.launches.live().find((r) => r.name === name);
	if (rec === undefined) {
		const closed = env.launches.closed(name);
		throw HerdrToolsError.validation(`${TOOL} name "${name}"`, closed === undefined ? `no launch of this session is named "${name}" — the record is the source of a revive (cwd, workspace, session); launch it anew` : endedText(closed));
	}
	if ((rec.kind ?? "pi") !== "pi") throw HerdrToolsError.validation(`${TOOL} name "${name}"`, `${name} was launched as ${rec.kind}: only pi is revived (its session is pi's) — launch a new agent of that kind if the work goes on`);
	if (rec.status === "closing") throw HerdrToolsError.validation(`${TOOL} name "${name}"`, `herdr_close is removing ${name} right now — a closing record is not revived; let the close end first`);
	if (!existsSync(rec.cwd)) throw HerdrToolsError.validation(`${TOOL} name "${name}"`, endedText(rec, true));
	const snapshot = await client.snapshot();
	const alive = snapshot.agents.find((a) => a.name === name);
	if (alive && ALIVE.has(alive.agent_status)) {
		throw HerdrToolsError.validation(`${TOOL} name "${name}"`, `a live agent with that name already exists (${alive.agent_status} in ${alive.pane_id}); it is not dead — write to it with herdr_send, or close it first`);
	}
	// NUT-245: a revive closes no pane. The record's pane still in herdr (a shell where the agent died, or the settled agent's) is where the revived one
	// starts — the name must be free, so only an agent of another name on that id refuses; a pane gone already means a new one, as for any launch.
	const oldPane = snapshot.panes.find((p) => p.pane_id === rec.paneId);
	const holder = snapshot.agents.find((a) => a.pane_id === rec.paneId);
	if (oldPane !== undefined && holder !== undefined && holder.name !== name) throw HerdrToolsError.validation(`${TOOL} name "${name}"`, `pane ${rec.paneId} is ${holder.name}'s: not revived — herdr renumbers ids, another agent sits where ${name} was; close it or launch ${name} anew`);
	const reusePane = oldPane === undefined ? undefined : { paneId: oldPane.pane_id, tabId: oldPane.tab_id, workspaceId: oldPane.workspace_id };
	// A reused pane is where it is (its workspace in the snapshot, not the record's); a new pane opens in the record's workspace, the launcher's when that one is gone.
	const ownWorkspace = snapshot.workspaces.some((w) => w.workspace_id === rec.workspaceId);
	const workspaceId = reusePane?.workspaceId ?? (ownWorkspace ? rec.workspaceId : env.env.HERDR_WORKSPACE_ID?.trim() || "");
	if (workspaceId === "") throw HerdrToolsError.validation(`${TOOL} name "${name}"`, `the record's workspace ${rec.workspaceId} is gone and this session has none to open the tab in`);
	const where = reusePane !== undefined ? `workspace ${workspaceId}` : ownWorkspace ? `workspace ${workspaceId}` : `the launcher's workspace ${workspaceId} (its own, ${rec.workspaceId}, is gone)`;
	// The session is exact, never guessed: the record's id resumed, or a fresh one — never `--continue`.
	const resumed = args.session !== false && rec.sessionId !== undefined;
	const fresh = randomUUID();
	const id = resumed && rec.sessionId !== undefined ? rec.sessionId : fresh;
	const base = rec.piArgs ?? defaultPiArgs(env);
	const piArgs = withSessionArg(base, resumed ? "--session" : "--session-id", id);
	const session = resumed
		? { kind: "resumed" as const, id, note: `Session ${id} resumed: the agent comes back with its context` }
		: { kind: "fresh" as const, id, note: args.session === false ? `Fresh session ${id} (session:false asked), same checkout` : `Revived without a session: the record has none (launched before sessions were recorded) — the agent starts fresh in the same checkout; --continue is never used` };
	const launcher = identityLabel(orchestratorIdentity(snapshot, env.env));
	// NUT-246: the record's pane holds a live agent of the record's name, idle or done (working and blocked are refused above) — it is not dead.
	// The text goes to it as a new turn, in its pane: no start (the server refuses a name a live agent carries), no new pane, nothing closed,
	// and the session flag is never touched — the agent lives on with its own context. The record stays and is followed again.
	if (holder !== undefined && holder.name === name && oldPane !== undefined && SETTLED.has(holder.agent_status)) return turnInPlace(client, { rec, holder, pane: oldPane, text, frame: `[revived by ${launcher} — your previous run settled; the text below is a new turn in this pane]`, self: orchestratorIdentity(snapshot, env.env), timeoutMs, timeout: args.timeout, env });
	const paneNote = reusePane === undefined ? `pane ${rec.paneId} was gone: new pane` : `started in its pane ${rec.paneId}`;
	const frame = `[revived by ${launcher} — your previous run stopped; ${resumed ? "your context is the session's" : "you start without your previous context"}]`;
	const was = rec.status === "gone" ? "gone" : "live";
	env.launches.replace(rec);
	let result: LaunchResult;
	try {
		result = await launch(client, { task: text, name, cwd: rec.cwd, ...(timeoutMs !== undefined ? { timeout: args.timeout } : {}) }, env, { tool: TOOL, override: { piArgs, workspaceId, frame, sessionId: id, ...(reusePane !== undefined ? { reusePane } : {}), // A record older than NUT-237 has no `carriesSelf`: its default argv injects `-e <self>` when the file exists — the trailer then, as at its launch.
carriesSelf: rec.carriesSelf ?? base.some((a, i) => a === "-e" && base[i + 1] !== undefined && env.selfExtension !== undefined && resolve(base[i + 1]!) === resolve(env.selfExtension)), ...(rec.branch !== undefined ? { worktree: { branch: rec.branch, base: rec.base ?? "main", mainCheckout: rec.mainCheckout } } : {}) } });
	} catch (err) {
		env.launches.unreplace(rec, was);
		throw err;
	}
	// The prompt file stays the checkout's: the revived argv still names it, so the new record adopts it (it goes when THAT record closes).
	const record = env.launches.live().find((r) => r.name === name && r !== rec);
	if (record !== undefined && rec.promptFile !== undefined) env.launches.markPromptFile(record, rec.promptFile);
	const head = `Revived ${name} in ${result.paneId} (tab ${result.tabId} in ${where} · cwd ${result.cwd}). ${reusePane === undefined ? `${paneNote} ${result.paneId}` : paneNote}. ${session.note}. The text went with one line in front: ${frame}`;
	const body = result.blocked
		? `WARNING: the text was NOT sent — herdr refused it with agent_blocked: ${name} waits for a human in ${result.paneId}. Decide there; once it is idle, pass it the text with herdr_send.`
		: `Nothing waits here: the watcher tells you as soon as it settles (idle|done) — SETTLED <state> ${name} ${result.paneId}, with its last lines — and also with BLOCKED, GONE or TIMEOUT.${args.timeout !== undefined ? ` Timeout ${args.timeout}: if it does not settle before, you get TIMEOUT and ${name} stays in herdr.` : ""} Meanwhile: herdr_status, herdr_read; close it with herdr_close.`;
	return { ...result, text: `${head} ${body}`, session };
}

/** NUT-246: the settled agent's revive — one prompt to the live agent in its pane, then the watch re-armed on the SAME record (its clock the call's). A refused prompt throws before anything is marked: the record is as it was. */
async function turnInPlace(client: HerdrClient, a: { rec: LaunchRecord; holder: AgentInfo; pane: PaneInfo; text: string; frame: string; self: ReturnType<typeof orchestratorIdentity>; timeoutMs: number | undefined; timeout: string | undefined; env: ReviveEnv }): Promise<ReviveResult> {
	const { rec, holder, pane } = a;
	const framed = `${a.frame}\n${a.text}`;
	const text = rec.carriesSelf && a.self.paneId ? `${framed}\n\n${launchTrailer(a.self)}` : framed;
	await client.promptAgent({ target: rec.name, text });
	a.env.launches.markTurn(rec, Date.now(), a.timeoutMs);
	const head = `Revived ${rec.name} in ${pane.pane_id} (tab ${pane.tab_id} in workspace ${pane.workspace_id} · cwd ${rec.cwd}). new turn in its pane ${pane.pane_id}: the agent was ${holder.agent_status}, nothing started, nothing closed. Session untouched: the agent lives on with its own context, nothing restarted. The text went with one line in front: ${a.frame}`;
	const body = `Nothing waits here: the watcher follows the record as after herdr_launch (SETTLED <state> ${rec.name} ${pane.pane_id} with its last lines — and also BLOCKED, GONE or TIMEOUT).${a.timeout !== undefined ? ` Timeout ${a.timeout}: if it does not settle before, you get TIMEOUT and ${rec.name} stays in herdr.` : ""} Meanwhile: herdr_status, herdr_read; close it with herdr_close.`;
	return { name: rec.name, paneId: pane.pane_id, tabId: pane.tab_id, workspaceId: pane.workspace_id, cwd: rec.cwd, blocked: false, ...(rec.branch !== undefined ? { branch: rec.branch } : {}), text: `${head} ${body}`, session: { kind: "resumed", id: rec.sessionId, note: "the agent lives on in its pane with its own context (no start, no session flag touched)" } };
}

/** The argv of a record older than NUT-237 (none stored): the builtin flags, as a plain launch would pass them. */
function defaultPiArgs(env: ReviveEnv): string[] {
	return buildPiArgs(defaultPiFlags(), { agentDir: env.agentDir, home: env.env.HOME, cwd: env.cwd, selfExtension: env.selfExtension, tool: TOOL }).args;
}

/** Why a name cannot be revived when its record ended. A closed record is only «closed» — what its close found (clean, merged) is not on the record; a checkout that is gone names the branch and its base, where the work went if it went anywhere. */
function endedText(rec: LaunchRecord, checkoutGone = false): string {
	const branch = rec.branch !== undefined ? ` (a worktree launch: branch ${rec.branch}, base ${rec.base ?? "its base"} — the merge, if it was merged, is there)` : "";
	if (checkoutGone) return `${rec.name}'s checkout ${rec.cwd} is gone — nothing to return to${branch}; launch a new agent if the work goes on`;
	return `${rec.name} is closed — nothing is left to return to${branch}; launch a new agent if the work goes on`;
}
