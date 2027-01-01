/**
 * `herdr_close` — close what this session created (spec §4, #37): an agent of
 * `herdr_launch` (its topology is closed and the record marked closed, #56), an
 * opening of `herdr_open` or a kept run pane of `herdr_run` (the `OwnedRegistry`),
 * each by name / id / label and without `force`. Anything else — a workspace, tab
 * or pane opened by hand, by another pi, another session's launch — is refused
 * unless `force:true`, and the refusal says what lives in there (agents, or a
 * bare shell). Idempotent, one line per target, never throws for one target's
 * failure (the line says what happened).
 *
 * NUT-150: a pane this session created inside an opened workspace / tab (the one `herdr_open` left, one of
 * `herdr_layout split`) closes ALONE by its pane id — `closeOwnPane` — refused while an agent lives in it, like
 * the whole. What herdr does with what the pane leaves empty is reported, never asked for: the emptied tab goes
 * with its last pane, and the workspace too when that was its only tab (herdr 0.9.5, verified live) — then the
 * record ends with it.
 */
import { existsSync } from "node:fs";

import type { HerdrClient } from "../client/herdr.ts";
import { closeTopology, TARGET_NOT_FOUND } from "../client/topology.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { describeAgents, describeAvailable } from "./format.ts";
import type { AgentInfo, PaneInfo, SessionSnapshot, Topology } from "../herdr-types.ts";
import type { LaunchRecord, LaunchRegistry } from "../session/launches.ts";
import type { OwnedRecord, OwnedRegistry, PaneOfOpening } from "../session/owned.ts";
import { checkoutState, deleteBranch, isMergedInto, mainCheckoutOf, removeWorktreeByPath, type Git } from "./worktree.ts";

export interface CloseArgs {
	targets?: string[];
	force?: boolean;
}

/** What `herdr_close` needs: the openings/runs and the launches of this session, and where this session's own pane is. */
export interface CloseAllDeps {
	client: HerdrClient;
	owned: OwnedRegistry;
	/** What `herdr_launch` started (#56): closed by name without `force`. */
	launches: LaunchRegistry;
	/** This pi's environment: `HERDR_PANE_ID` is never closed (the model would kill itself). */
	env?: Record<string, string | undefined>;
	/** #94: a worktree launch is judged with git before it goes (D7). */
	git: Git;
}

const NOT_FOUND = new Set([...TARGET_NOT_FOUND, "agent_not_found"]);

/** Something herdr has right now, by id or label; `agents` = what lives in it (an agent per pane). */
interface Found {
	kind: "workspace" | "tab" | "pane";
	id: string;
	label: string;
	workspaceId: string;
	agents: AgentInfo[];
	/** True when this session's own pane is inside. */
	holdsOwnPane: boolean;
}

/**
 * #69 (M1): where an unlocated record may be looked up — only the kind its topology creates, and a tab only
 * in this session's workspace (where a tab launch creates it). A label some other kind merely shares authorizes nothing.
 */
interface Restriction {
	kind: Topology;
	workspaceId: string | undefined;
}

function findIn(snapshot: SessionSnapshot, target: string, ownPane: string | undefined, restriction?: Restriction): Found | undefined {
	const agentsIn = (paneIds: string[]) => snapshot.agents.filter((a) => paneIds.includes(a.pane_id));
	const inScope = (kind: Found["kind"], workspaceId: string): boolean => restriction === undefined || (restriction.kind === kind && (kind === "workspace" || workspaceId === restriction.workspaceId));
	// Under a restriction only a label counts: the name of an unlocated record is what it was created with, never an id.
	const named = (id: string, label: string): boolean => (restriction === undefined ? id === target || label === target : label === target);
	const ws = snapshot.workspaces.find((w) => inScope("workspace", w.workspace_id) && named(w.workspace_id, w.label));
	if (ws) {
		const paneIds = snapshot.panes.filter((p) => p.workspace_id === ws.workspace_id).map((p) => p.pane_id);
		return { kind: "workspace", id: ws.workspace_id, label: ws.label, workspaceId: ws.workspace_id, agents: agentsIn(paneIds), holdsOwnPane: paneIds.includes(ownPane ?? "\u0000") };
	}
	const tab = snapshot.tabs.find((t) => inScope("tab", t.workspace_id) && named(t.tab_id, t.label));
	if (tab) {
		const paneIds = snapshot.panes.filter((p) => p.tab_id === tab.tab_id).map((p) => p.pane_id);
		return { kind: "tab", id: tab.tab_id, label: tab.label, workspaceId: tab.workspace_id, agents: agentsIn(paneIds), holdsOwnPane: paneIds.includes(ownPane ?? "\u0000") };
	}
	// A pane carries no label (a split gets none): an unlocated pane launch is never resolved here — looked up by hand, closed by its id.
	if (restriction !== undefined) return undefined;
	const agent = snapshot.agents.find((a) => a.name === target);
	const paneId = agent?.pane_id ?? target;
	const pane = snapshot.panes.find((p) => p.pane_id === paneId);
	if (pane) return { kind: "pane", id: pane.pane_id, label: pane.label ?? "", workspaceId: pane.workspace_id, agents: agentsIn([pane.pane_id]), holdsOwnPane: pane.pane_id === ownPane };
	return undefined;
}

function alive(found: Found): string {
	return found.agents.length > 0 ? describeAgents(found.agents) : "a pane without an agent (a shell)";
}

function naming(found: Found): string {
	return `${found.kind} ${found.id}${found.label ? ` "${found.label}"` : ""}`;
}

/**
 * #69 (M1): what the lookup of an unlocated record searched when it found nothing — its own kind only (a tab, in
 * this session's workspace), and for a pane nothing at all (a split carries no label). The line names that kind,
 * not «nothing in herdr».
 */
function nothingNamed(rec: LaunchRecord): string {
	switch (rec.topology) {
		case "workspace":
			return "no workspace carries its name";
		case "tab":
			return "no tab of this workspace carries its name";
		case "pane":
			return "a pane carries no name (nothing is looked up by it)";
	}
}

/** One line per target, in order; a target's failure is its line, never a throw. */
export async function closeTargets(deps: CloseAllDeps, args: CloseArgs): Promise<string> {
	const { client, owned } = deps;
	const raw = (args.targets ?? []).map((t) => t.trim()).filter((t) => t !== "");
	if (raw.length === 0) {
		throw HerdrToolsError.validation("herdr_close targets", "empty — pass launched agents, panes/tabs/workspaces opened by this session (ids or labels), or any target with force:true");
	}
	const force = args.force === true;
	// Spec §4: every tool fails with `no herdr` outside herdr, even when its answer would not need herdr.
	await client.ensureAvailable();
	const lines: string[] = [];
	let snapshot: SessionSnapshot | undefined;
	const snapshotOf = async (): Promise<SessionSnapshot> => (snapshot ??= await client.snapshot());
	for (const target of raw) {
		// 1. A pane this session created inside an opened workspace / tab (NUT-150): closed alone, by its pane id.
		const recorded = owned.findPane(target);
		if (recorded) {
			lines.push(await closeOwnPane(client, owned, recorded, force, await snapshotOf(), deps.env?.HERDR_PANE_ID));
			continue;
		}
		// 2. An opening / run pane of this session.
		const mine = owned.find(target);
		if (mine) {
			lines.push(await closeOwn(client, owned, mine, force, await snapshotOf()));
			continue;
		}
		// 2. An agent this session launched (#56): closed by name, whatever `force` says.
		const launched = deps.launches.find(target);
		if (launched) {
			await followMoved(deps, launched, snapshotOf);
			lines.push(await closeLaunch({ deps: { client, git: deps.git }, launches: deps.launches, rec: launched }));
			continue;
		}
		// One whose creation is still in flight has no location yet (`find` skips it): nothing to close — not even with `force`.
		if (deps.launches.pending(target)) {
			lines.push(`${target} does not exist in herdr yet — it is being created; retry`);
			continue;
		}
		// 4. Anything else in herdr. An unlocated record (#69) is looked up by its label, on its own kind only (M1).
		const unlocated = deps.launches.unlocated(target);
		const current = await snapshotOf();
		const found = findIn(current, target, deps.env?.HERDR_PANE_ID, unlocated ? { kind: unlocated.topology, workspaceId: deps.env?.HERDR_WORKSPACE_ID } : undefined);
		if (!found) {
			if (unlocated && force) {
				// m2 (#69): the model forces it — the remedy (looked up and closed by id) was followed, or nothing was ever created: the record ends, like an opening whose target is gone.
				deps.launches.markClosed(unlocated);
				lines.push(`${target} marked closed — ${nothingNamed(unlocated)} and it was closed with force (closed by hand by its id?); name released`);
				continue;
			}
			lines.push(
				unlocated
					? `${target} NOT closed — its creation answered malformed and left no id (${unlocated.note}); ${nothingNamed(unlocated)}: look for it with herdr_status and close it with force:true by its id — it is still this session's`
					: `${target} does not exist — ${listing(current)}`,
			);
			continue;
		}
		if (found.holdsOwnPane) {
			lines.push(
				found.kind === "pane"
					? `${target} NOT closed — it is your own pane: do not close yourself`
					: `${target} NOT closed — it holds your own pane (${deps.env?.HERDR_PANE_ID}): close the other pane_ids one by one`,
			);
			continue;
		}
		if (!force && !unlocated) {
			lines.push(`${target} NOT closed — this session did not create it (${naming(found)}) and something lives in there: ${alive(found)}; use force:true to close it anyway`);
			continue;
		}
		if (unlocated) {
			// #69: this session did create it — herdr just never said where; the label says, and the record ends with it.
			lines.push(await closeLaunch({ deps: { client, git: deps.git }, launches: deps.launches, rec: unlocated, target: { topology: found.kind, targetId: found.id } }));
			continue;
		}
		try {
			await closeTopology(client, { topology: found.kind, targetId: found.id });
			lines.push(`${target} closed (${found.kind} ${found.id})${freedUnlocated(deps.launches, found, deps.env?.HERDR_WORKSPACE_ID)}`);
		} catch (err) {
			lines.push(`${target} NOT closed — ${withoutPrefix(err)}`);
		}
	}
	return lines.join("\n");
}

/**
 * m2 (#69): the remedy of an unlocated record is to close what it left by id, with `force` — the record ends with
 * that close, or its name would stay reserved for the session. Which record it was cannot be read off the id: the one
 * unlocated record of that topology, sitting where this session's launches create (a tab or pane in the session's own
 * workspace), or the one named by what was closed. With more candidates and no name nothing is guessed: they stay.
 */
function freedUnlocated(launches: LaunchRegistry, found: Found, ownWorkspace: string | undefined): string {
	const candidates = launches.unlocatedOf(found.kind).filter((r) => found.kind === "workspace" || found.workspaceId === ownWorkspace);
	const rec = candidates.length === 1 ? candidates[0] : candidates.find((r) => r.name === found.label);
	if (rec === undefined) return "";
	launches.markClosed(rec);
	return `; ${rec.name} marked closed (launched without an id: its creation answered malformed)`;
}

/**
 * NUT-214: a launched agent that was moved with `herdr_layout` after its record was written — an idle one has no
 * watcher to tell `MOVED`, so the record still names the pane it left. When that pane is gone from the tree and an
 * agent of the record's name lives elsewhere (the name is unique among live agents), the record follows through
 * `markMoved`, as the watcher makes it: what gets closed is the pane it is in now. A worktree launch follows its pane
 * id too: `closeWorktree` closes that pane where it lives, before the workspace and the checkout (NUT-241). A
 * snapshot that cannot be read corrects nothing — the close goes on with what the record says.
 */
async function followMoved(deps: CloseAllDeps, rec: LaunchRecord, snapshotOf: () => Promise<SessionSnapshot>): Promise<void> {
	if (rec.paneId === "") return;
	let snapshot: SessionSnapshot;
	try {
		snapshot = await snapshotOf();
	} catch {
		return;
	}
	if (snapshot.panes.some((p) => p.pane_id === rec.paneId)) return;
	const now = snapshot.agents.find((a) => a.name === rec.name);
	if (!now || now.pane_id === rec.paneId) return;
	deps.launches.markMoved(rec, { paneId: now.pane_id, tabId: now.tab_id, workspaceId: now.workspace_id });
}

/** Panes an owned record closes: its own pane, every pane of its tab, or of its workspace — what `closeTopology` will take. */
function panesOfRecord(snapshot: SessionSnapshot, rec: OwnedRecord): string[] {
	return snapshot.panes
		.filter((p) => (rec.topology === "pane" ? p.pane_id === rec.targetId : rec.topology === "tab" ? p.tab_id === rec.targetId : p.workspace_id === rec.targetId))
		.map((p) => p.pane_id);
}

/** Own opening / run: closed without `force` unless an agent lives anywhere in what gets closed (somebody started one there) — then named, like any refusal. */
async function closeOwn(client: HerdrClient, owned: OwnedRegistry, rec: OwnedRecord, force: boolean, snapshot: SessionSnapshot): Promise<string> {
	const paneIds = panesOfRecord(snapshot, rec);
	const agents = snapshot.agents.filter((a) => paneIds.includes(a.pane_id));
	if (agents.length > 0 && !force) {
		return `${rec.targetId} NOT closed — it is this session's but something lives in there: ${describeAgents(agents)}; use force:true to close it anyway`;
	}
	try {
		await closeTopology(client, rec);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			// Already gone from herdr (closed by hand): nothing to close, the record just ends.
			owned.markClosed(rec);
			return `${rec.targetId} no longer exists in herdr (closed by hand?) — marked closed`;
		}
		return `${rec.targetId} NOT closed — ${withoutPrefix(err)}; it is still this session's: retry`;
	}
	owned.markClosed(rec);
	return `${rec.targetId} closed (${rec.topology} ${rec.targetId})`;
}

/**
 * NUT-150: one recorded pane of an opened workspace / tab — closed alone without `force` unless an agent lives in
 * it (the same rule as the whole: named, then closed with `force`). Herdr closes what the pane leaves empty by
 * itself (verified live, herdr 0.9.5): the tab when the pane was its last, the workspace when that tab was its
 * only — claimed in the line only when the snapshot before the close still had it (`emptiedWith`), the record
 * ending with its target either way. A pane herdr no longer has ends its record like a gone opening does. Never
 * throws for this one target.
 */
async function closeOwnPane(client: HerdrClient, owned: OwnedRegistry, { rec, pane }: PaneOfOpening, force: boolean, before: SessionSnapshot, ownPane: string | undefined): Promise<string> {
	const { paneId } = pane;
	const where = `pane of ${rec.topology} ${rec.targetId}`;
	if (paneId === ownPane) return `${paneId} NOT closed — it is your own pane: do not close yourself`;
	const agents = before.agents.filter((a) => a.pane_id === paneId);
	if (agents.length > 0 && !force) {
		return `${paneId} NOT closed — it is this session's (${where}) but something lives in there: ${describeAgents(agents)}; use force:true to close it anyway`;
	}
	try {
		await client.closePane(paneId);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			// Already gone from herdr (closed by hand): nothing to close, the record just forgets it.
			owned.forgetPane(rec, paneId);
			return `${paneId} no longer exists in herdr (closed by hand?) — forgotten${await emptiedWith(rec, client, owned, before)}`;
		}
		return `${paneId} NOT closed — ${withoutPrefix(err)}; it is still this session's: retry`;
	}
	owned.forgetPane(rec, paneId);
	return `${paneId} closed (${where})${await emptiedWith(rec, client, owned, before)}`;
}

/**
 * What the closed pane left empty, judged against the snapshot taken BEFORE the close: the tab of a tab opening,
 * the workspace of a workspace opening is claimed («it was left empty») only when herdr had it before and no longer has
 * it after — this close emptied it. Gone already before (a move had taken its last pane and herdr closed it then),
 * nothing is claimed; either way, with no recorded pane left, the record ends with its target. "" while herdr
 * still has it, when a recorded pane remains, or when it cannot be asked.
 */
async function emptiedWith(rec: OwnedRecord, client: HerdrClient, owned: OwnedRegistry, before: SessionSnapshot): Promise<string> {
	const has = (s: SessionSnapshot): boolean => (rec.topology === "tab" ? s.tabs.some((t) => t.tab_id === rec.targetId) : s.workspaces.some((w) => w.workspace_id === rec.targetId));
	let after: SessionSnapshot;
	try {
		after = await client.snapshot();
	} catch {
		return "";
	}
	if (has(after) || rec.panes.length > 0) return "";
	const emptiedNow = has(before);
	owned.markClosed(rec);
	return emptiedNow ? (rec.topology === "tab" ? ` · tab ${rec.targetId} closed (it was left empty)` : ` · workspace ${rec.targetId} closed (it was left empty)`) : "";
}

/** What a close needs to judge and remove a worktree launch (D7): herdr and git. */
export interface CloseDeps {
	client: Pick<HerdrClient, "closeTab" | "closePane" | "closeWorkspace" | "removeWorktree" | "snapshot">;
	git: Git;
}

/** What the cleanup rule of the repo workspace needs of herdr (D2, NUT-151). */
export type EmptyWorkspaceClient = Pick<HerdrClient, "snapshot" | "closeWorkspace">;

/**
 * A bare pane (verified live, herdr 0.9.5; the fake says the same): no agent kind and status `unknown` — a shell
 * nobody typed into. Anything else is not bare: an agent kind (live or exited), `idle`/`done` (a pane that had, or
 * waits for, an agent), `working` (something runs), a field missing (unknown shape).
 */
function bare(p: PaneInfo): boolean {
	return (p.agent ?? null) === null && p.agent_status === "unknown";
}

/** Why the workspace stays, or "" when nothing lives in it (only bare panes, no agent). */
function livesIn(snapshot: SessionSnapshot, workspaceId: string): string {
	const panes = snapshot.panes.filter((p) => p.workspace_id === workspaceId);
	const agents = snapshot.agents.filter((a) => a.workspace_id === workspaceId);
	if (agents.length > 0) return `${describeAgents(agents)} live${agents.length === 1 ? "s" : ""} there`;
	const withAgent = panes.filter((p) => (p.agent ?? null) !== null);
	if (withAgent.length > 0) return `a pane with an agent (${withAgent.map((p) => p.pane_id).join(", ")})`;
	const running = panes.find((p) => p.agent_status === "working");
	if (running) return `a pane with something running (${running.pane_id})`;
	const waiting = panes.find((p) => !bare(p) && (p.agent_status === "idle" || p.agent_status === "done"));
	if (waiting) return `a pane that waits for or has lost its agent (${waiting.pane_id}, ${waiting.agent_status})`;
	const odd = panes.find((p) => !bare(p));
	if (odd) return `a pane of no known shape (${odd.pane_id})`;
	return "";
}

/**
 * D2 (NUT-151): at cleanup the workspace herdr opened for the repository is closed **only if nothing lives in it** —
 * no agent, only bare panes — judged on the snapshot (the one read that lists panes; verified live: `workspace.get`
 * carries counts only). One with an agent, something running or a pane of unknown shape stays, and the line says why;
 * a refused snapshot keeps it too, said. A workspace the snapshot no longer lists is gone already (closed by hand):
 * nothing to decide, nothing said. A failed `workspace.close` is a note, never a failure of the cleanup. Never
 * throws; "" when there is nothing to say. `taken` (NUT-212): the snapshot the worktree close already read — then
 * herdr is not asked again.
 */
export async function closeEmptyWorkspace(client: EmptyWorkspaceClient, workspaceId: string, taken?: SessionSnapshot): Promise<string> {
	const kept = (why: string): string => `; workspace ${workspaceId} (the repo's) kept — ${why}`;
	const snapshot = taken ?? (await client.snapshot().catch((err: unknown) => kept(withoutPrefix(err))));
	if (typeof snapshot === "string") return snapshot;
	if (!snapshot.workspaces.some((w) => w.workspace_id === workspaceId)) return "";
	const why = livesIn(snapshot, workspaceId);
	if (why !== "") return kept(why);
	try {
		await client.closeWorkspace(workspaceId);
	} catch (err) {
		if (err instanceof HerdrMethodError && err.code === "workspace_not_found") return "";
		return `; workspace ${workspaceId} (the repo's) NOT closed — ${withoutPrefix(err)}`;
	}
	return `; workspace ${workspaceId} (the repo's) closed`;
}

/** What a close needs of the launch registry: the shared-worktree guard (NUT-149), the `closing` mark and its undo (NUT-204), and the end. */
type CloseLaunches = Pick<LaunchRegistry, "markClosed" | "markClosing" | "markNotClosed" | "sharingWith">;

type CloseLaunchArgs = { deps: CloseDeps; launches: CloseLaunches; rec: LaunchRecord; target?: { topology: Topology; targetId: string } };

/** NUT-204: the close running for each record — a `herdr_close` on a record already `closing` waits for it and answers with its result. In memory only: a record found `closing` at load has none, and is closed like any live one. */
const closing = new WeakMap<LaunchRecord, Promise<string>>();

/**
 * A launched agent (#56): its topology is closed without `force` — closing it is what the record is for. `target`
 * overrides the record's own location (#69: an unlocated record resolved by its label). A worktree launch goes
 * through D7's rule first (`closeWorktree`). Idempotent while it runs (NUT-204): a second call waits for the first.
 */
export function closeLaunch(args: CloseLaunchArgs): Promise<string> {
	const running = closing.get(args.rec);
	if (running) return running;
	const done = runClose(args).finally(() => closing.delete(args.rec));
	closing.set(args.rec, done);
	return done;
}

/** NUT-204: what a record was before its close began — what a refused close gives back. */
const beforeClosing = (rec: LaunchRecord): "live" | "gone" => (rec.status === "gone" ? "gone" : "live");

async function runClose({ deps, launches, rec, target = rec }: CloseLaunchArgs): Promise<string> {
	const client = deps.client;
	if (rec.branch) return closeWorktree({ deps, launches, rec, target });
	// NUT-204: `closing` from the first removal step until markClosed — the watcher does not follow it, so a poll already out never tells GONE for this pane.
	const was = beforeClosing(rec);
	launches.markClosing(rec);
	try {
		await closeTopology(client, target);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			launches.markClosed(rec);
			return `${rec.name} no longer exists in herdr (closed by hand?) — marked closed`;
		}
		launches.markNotClosed(rec, was);
		return `${rec.name} NOT closed — ${withoutPrefix(err)}; it is still this session's: retry`;
	}
	launches.markClosed(rec);
	return `${rec.name} closed (${target.topology} ${target.targetId})`;
}

/** Whether herdr still knows the workspace `workspaceId` — a refused snapshot counts as yes (the `herdr worktree remove` form is the one to try first). NUT-244. */
async function workspaceThere(client: Pick<HerdrClient, "snapshot">, workspaceId: string): Promise<boolean> {
	try {
		return (await client.snapshot()).workspaces.some((w) => w.workspace_id === workspaceId);
	} catch {
		return true;
	}
}

/**
 * D7 at close (#94): a worktree is removed only when its checkout is clean and its branch is merged into its
 * base — otherwise it stays, with its workspace open and the reason; `branch -d` never forces. The record ends
 * with the removal (or when herdr no longer has the workspace), and stays live while the worktree stays.
 * NUT-149: while other live records joined that worktree (agents in tabs of its workspace), the worktree is
 * never removed — herdr takes the whole workspace down with it, unforced (probe 4, `docs/probe-149.md`).
 * NUT-241: an agent moved OUT of the worktree's workspace would survive the removal on a deleted cwd — that pane
 * closes first, wherever it lives; only `idle` or `done` goes, a working or blocked one refuses the close, and a
 * pane gone already is no error.
 * NUT-243: when herdr no longer has the workspace (dropped with its last pane, a restart), the checkout that is still
 * there is removed **by its path** — `git worktree remove <path>` from the main checkout, unforced, judged by D7 as
 * above — then the branch as today; a refused removal keeps both with the two commands.
 */
export async function closeWorktree({ deps, launches, rec, target = rec }: CloseLaunchArgs): Promise<string> {
	const { client, git } = deps;
	const branch = rec.branch ?? "";
	const where = `${target.topology} ${target.targetId} · ${rec.name}`;
	// #69: an unlocated record carries no id of its own — the worktree's workspace is the one `herdr_close` found by its label (`target`).
	const worktreeWorkspace = target.targetId;
	// NUT-244: the by-hand remedy names the removal that exists — herdr's while it has the workspace, git's by the path once it is gone.
	const byHand = (remove: string): string => `by hand: ${remove} and git branch -d ${branch}`;
	const HERDR_REMOVE = `herdr worktree remove --force --workspace ${worktreeWorkspace}`;
	const GIT_REMOVE = `git worktree remove --force ${rec.cwd}`;
	// NUT-149: the guard before any judgement — a shared worktree stays while a live record still uses it. It ignores `force` on purpose, as D7's rule does: the sharers are live agents this session launched, not this close's to kill — they are closed by name first, one by one.
	const sharing = launches.sharingWith(rec);
	if (sharing.length > 0) {
		const names = sharing.map((r) => r.name).join(", ");
		const one = sharing.length === 1;
		return `${rec.name} NOT closed — worktree shared with ${names} (living in its ${where}) and herdr would take ${one ? "it" : "them"} with the worktree; close ${one ? "it" : "them"} first (herdr_close ${names}); the worktree and its workspace stay there and are still this session's`;
	}
	const was = beforeClosing(rec);
	// NUT-241: the moved pane once it is closed — before the worktree goes, so a failed removal still says it.
	let closedPane = "";
	try {
		// The checkout can be gone already (closed by hand): nothing to judge then.
		const present = existsSync(rec.cwd);
		const main = rec.mainCheckout ?? (await mainCheckoutOf(git, rec.cwd));
		const state = present ? await checkoutState(git, rec.cwd) : { clean: true, changes: 0 };
		const merged = !present || (rec.base !== undefined && main !== undefined && (await isMergedInto({ git, repoRoot: main, branch, base: rec.base })));
		if (!state.clean || !merged) {
			const why = !state.clean ? `the checkout has uncommitted changes (${state.changes} ${state.changes === 1 ? "entry" : "entries"} in ${rec.cwd})` : `branch ${branch} has commits unmerged into ${rec.base}`;
			// NUT-244: the remedy is the one that exists — `herdr worktree remove` while herdr still has the workspace, git by the path once it is gone (NUT-243).
			const kept = await workspaceThere(client, worktreeWorkspace);
			return `${rec.name} NOT closed — worktree kept: ${why}; ${kept ? `its workspace stays open (${where}) and is still this session's; when you have reviewed it: ${byHand(HERDR_REMOVE)}` : `its workspace ${worktreeWorkspace} is gone and the checkout is still this session's; when you have reviewed it: ${byHand(GIT_REMOVE)}`}`;
		}
		// NUT-212: `herdr worktree remove` takes the whole workspace with it, unforced, whatever lives in there (probe 4 of `docs/probe-149.md`) —
		// NUT-149 spares the agents that joined through a launch, not one moved there by hand, so what lives beside the launch is read here.
		// One snapshot before anything goes — who lives beside the launch, and D2's judgement of the repo workspace; a
		// refused one refuses the close, rather than remove blind.
		let around: SessionSnapshot;
		try {
			around = await client.snapshot();
		} catch (err) {
			return `${rec.name} NOT closed — ${withoutPrefix(err)}; it is still this session's: retry`;
		}
		const beside = neighbours(around, worktreeWorkspace, rec.paneId);
		// NUT-238: the checkout is any neighbour's cwd — working, idle, done or blocked — and a settled agent can still be steered on its
		// next turn: it stays until every one of them is closed (their records, by name).
		if (beside.length > 0) {
			const names = beside.map((a) => a.name ?? a.pane_id).join(", ");
			return `${rec.name} NOT closed — worktree kept: ${describeAgents(beside)} live${beside.length === 1 ? "s" : ""} there — the checkout is ${beside.length === 1 ? "its" : "their"} cwd; its workspace stays open (${where}) and is still this session's; close ${names} first, then ${rec.name} again`;
		}
		let gone: string | undefined;
		let byPath = false;
		// NUT-204: from the first removal step until markClosed the record is `closing` — the watcher does not follow it, so a poll already out never tells GONE for this pane; a refusal below makes it what it was (live, or gone) again.
		// NUT-241: the agent's pane outside the worktree's workspace goes first — refused while it works or waits for a human.
		const moved = movedPane(around, rec.paneId, worktreeWorkspace);
		if (moved.agent && moved.agent.agent_status !== "idle" && moved.agent.agent_status !== "done") {
			return `${rec.name} NOT closed — ${moved.agent.name ?? rec.name} is ${moved.agent.agent_status} in ${moved.pane?.pane_id} (workspace ${moved.pane?.workspace_id}), outside the worktree's workspace, and only an idle or done agent's pane closes there; nothing was closed: the worktree, its workspace and its branch are still this session's; when it settles (idle or done), herdr_close ${rec.name} again`;
		}
		launches.markClosing(rec);
		try {
			if (moved.pane) {
				try {
					await client.closePane(moved.pane.pane_id);
					closedPane = `pane ${moved.pane.pane_id} closed in ${moved.pane.workspace_id}`;
				} catch (err) {
					// Gone already (closed by hand): not an error — the workspace and the checkout go on as today.
					if (!(err instanceof HerdrMethodError && NOT_FOUND.has(err.code))) throw err;
				}
			}
			await client.removeWorktree(worktreeWorkspace);
		} catch (err) {
			if (!(err instanceof HerdrMethodError && err.code === "workspace_not_found")) throw err;
			gone = worktreeWorkspace;
		}
		// NUT-243: the workspace is gone but the checkout is still mounted — nothing in herdr to remove it; git does, by its path.
		if (gone !== undefined && existsSync(rec.cwd)) {
			const removed = main !== undefined ? await removeWorktreeByPath(git, main, rec.cwd) : { removed: false, reason: "git did not say which the main checkout is" };
			if (!removed.removed) {
				launches.markNotClosed(rec, was);
				return `${rec.name} NOT closed — worktree kept: workspace ${gone} no longer exists and git refused the removal: ${removed.reason}; it is still this session's; when you have reviewed it: ${byHand(GIT_REMOVE)}`;
			}
			byPath = true;
			gone = undefined;
		}
		const deleted = main !== undefined ? await deleteBranch(git, main, branch) : { deleted: false, reason: "git did not say which the main checkout is" };
		launches.markClosed(rec);
		const branchNote = deleted.deleted ? `branch ${branch} deleted` : `branch ${branch} kept: ${deleted.reason}`;
		// D2 (NUT-151): the workspace herdr opened for the repository, if any — only while nothing lives in it (a note either way; never fails the close).
		const emptied = rec.repoWorkspaceId !== undefined ? await closeEmptyWorkspace(client, rec.repoWorkspaceId, around) : "";
		const paneNote = closedPane === "" ? "" : `${closedPane}; `;
		return paneNote + (gone ? `workspace ${gone} no longer existed and the checkout is gone already; ${branchNote}${emptied}; ${rec.name} closed (${where})` : `worktree ${rec.name} removed${byPath ? " by its path" : ""} (${branchNote})${emptied}; ${rec.name} closed (${where})`);
	} catch (err) {
		launches.markNotClosed(rec, was);
		// NUT-241: the pane went before the removal failed — said in front, so a retry (or the remedy) knows it is gone. The workspace was there for the removal (NUT-244: the path form is named where the workspace is known to be gone).
		return `${closedPane === "" ? "" : `${closedPane} — `}${rec.name} NOT closed — ${withoutPrefix(err)}; it is still this session's; if it persists: ${byHand(HERDR_REMOVE)}`;
	}
}

/** NUT-241: the record's pane when it sits outside the worktree's workspace (moved there by hand or by `herdr_layout`), with the agent in it if any — `pane: undefined` when it is gone already or still inside (it goes with the workspace). */
function movedPane(snapshot: SessionSnapshot, paneId: string, worktreeWorkspace: string): { pane: PaneInfo | undefined; agent: AgentInfo | undefined } {
	if (paneId === "") return { pane: undefined, agent: undefined };
	const pane = snapshot.panes.find((p) => p.pane_id === paneId && p.workspace_id !== worktreeWorkspace);
	return { pane, agent: pane && snapshot.agents.find((a) => a.pane_id === paneId) };
}

/** NUT-212: the agents that live in `workspaceId` beside the pane `own`, read off the snapshot taken before the close. The launch's own agent is not a neighbour. */
function neighbours(snapshot: SessionSnapshot, workspaceId: string, own: string): AgentInfo[] {
	return snapshot.agents.filter((a) => a.workspace_id === workspaceId && a.pane_id !== own);
}

function listing(snapshot: SessionSnapshot): string {
	const workspaces = snapshot.workspaces.map((w) => `${w.workspace_id} "${w.label}"`).join(", ");
	const tabs = snapshot.tabs.map((t) => t.tab_id).join(", ");
	return `workspaces: ${workspaces}; tabs: ${tabs}; ${describeAvailable(snapshot)}`;
}
