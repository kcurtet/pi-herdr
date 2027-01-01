/**
 * Who may reach whom (the spec NUT-61; NUT-191 wires it on `herdr_send`, NUT-193 on `herdr_keys` and `herdr_run`, NUT-194 on `herdr_layout`): the admission question every
 * mutating tool asks before anything is typed or moved — *may this caller reach this target?* — answered
 * live at every call from two sources, never cached (a cache of it is an anti-goal of the spec):
 *
 *   1. the records: the session files under the cache root (`<cacheRoot>/herdr-tools/launches/<pane>.json`,
 *      launch-store.ts) — the file that holds the target names the session that launched or opened it;
 *   2. the herdr tree (the snapshot): whether that session has a live agent.
 *
 * Admitted when (1) the target's record is in the CALLER's file — this session launched it or opened it, live
 * or `gone` — or (2) the target is seated in the caller's cwd (the cwd herdr reports for it is this pi's own,
 * real paths: a builder and its reviewer, NUT-178) — or (3) the CALLER's record is in the TARGET's file: the target
 * is the session that launched or opened the caller (NUT-242, a worktree builder asking its orchestrator — its
 * worktree is not the launcher's cwd, so neither other rule applies), live or `gone` as in (1). Nobody else: a
 * worker never reaches another session's worker.
 *
 * A refusal is one line (D-D and the dead-orchestrator ruling), final for the caller, naming the legitimate path:
 *
 *   NOT admitted — <name> (<pane>) was launched by <session pane>; ask it to relay, or its orchestrator
 *   NOT admitted — <name> (<pane>) was launched by hand; ask the user
 *   NOT admitted — <name> (<pane>) was launched by <session pane>, which is gone; ask the user
 *
 * The caller is the session's pane (`HERDR_PANE_ID`), never an argument. A session without one has no file, so
 * nothing is admitted to it — not by the cwd rule either: its refusal is the one for the target's owner. The
 * target's identity comes from the tree (the tool resolved it first: by name for an agent, by pane id otherwise).
 * Reads (`herdr_status`, `herdr_read`) never come here: they are open to every session (D-C).
 */
import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { HerdrToolsError } from "../errors.ts";
import type { AgentInfo, SessionSnapshot } from "../herdr-types.ts";
import { fileLaunchStore, LAUNCHES_DIR } from "./launch-store.ts";
import type { LaunchRecord } from "./launches.ts";
import type { OwnedRecord } from "./owned.ts";

export interface ReachCaller {
	/** The session's pane (`HERDR_PANE_ID`); "" when absent — then nothing is admitted. */
	paneId: string;
	/** This session's cwd (pi's own). */
	cwd: string;
	/** Panes this session created that no file holds (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
}

/** The target as the tree has it — an `AgentInfo`, or a `PaneInfo` for a bare pane — passed as it came from the snapshot. */
export type ReachTarget = Pick<AgentInfo, "pane_id" | "name" | "cwd">;

export type Admission = { admitted: true } | { admitted: false; refusal: string };

/** One session's file as read: the pane in its name, and what the file holds. */
export interface SessionRecords {
	paneId: string;
	records: LaunchRecord[];
	openings: OwnedRecord[];
}

/**
 * Every session's file under the cache root, read NOW — one read of the directory per call, each `<pane>.json`
 * through the store's own loader (a file that is missing, unreadable or half-shaped loads as what can be trusted of
 * it, never a throw). `[]` without a cache root or without the directory. Nothing is kept between calls.
 */
export function readSessionRecords(cacheRoot: string | undefined): SessionRecords[] {
	if (!cacheRoot) return [];
	const dir = join(cacheRoot, LAUNCHES_DIR);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const out: SessionRecords[] = [];
	for (const file of names.filter((n) => n.endsWith(".json")).sort()) {
		const paneId = file.slice(0, -".json".length);
		if (paneId === "") continue;
		const store = fileLaunchStore(join(dir, file));
		out.push({ paneId, records: store.load(), openings: store.loadOpenings() });
	}
	return out;
}

/**
 * The one admission question. `sessions` is `readSessionRecords` at this call; `snapshot` the tree as the tool
 * took it. Rule (1) first — the caller's own panes, then its OWN file: by the pane the target sits in now, or an
 * opening, whatever the ranking below says (a stale file of a dead session that holds the same pane and sorts
 * first decides nothing against the live launcher); by name alone only when the record's cwd seats with the
 * target's (an idle launch moved by hand keeps its record's old pane AND its cwd: admission follows the record,
 * NUT-64) and the caller's file is the one holder — a stale record of the same name never admits (D-F: a
 * hand-launched agent is reached through rule 2 only). Then rule (2), then rule (3): the caller's own record in
 * the file of the target's pane — the reverse of rule (1), by pane id only (a record that merely carries the
 * caller's name admits nobody: a stranger of the same name is not the launcher's). A refusal follows the ranking: no record
 * anywhere → by hand; the session of the file that ranks first has no live agent → gone; else that session.
 */
export function mayReach(caller: ReachCaller, target: ReachTarget, sessions: readonly SessionRecords[], snapshot: SessionSnapshot): Admission {
	const known = caller.paneId !== "";
	const own = known ? sessions.find((s) => s.paneId === caller.paneId) : undefined;
	const ownRank = own === undefined ? undefined : holdRank(own, target);
	const owner = ownerOf(sessions, target);
	const byNameAlone = ownRank === HOLD_NAME && owner === caller.paneId && sessions.filter((s) => holdRank(s, target) === HOLD_NAME).length === 1;
	if (known && (caller.ownPanes?.includes(target.pane_id) === true || (ownRank !== undefined && ownRank <= HOLD_OPENING) || byNameAlone)) return { admitted: true };
	if (known && seated(target.cwd, caller.cwd)) return { admitted: true };
	// Rule (3): the target is the session whose file holds the caller's own record (its launcher, NUT-242) — by pane id, whatever the caller's name.
	if (known && launchedBy(sessions, target.pane_id, caller.paneId)) return { admitted: true };
	const label = target.name ? `${target.name} (${target.pane_id})` : target.pane_id;
	// A caller the ranking names while nothing soundly holds the target for it (a name tie it did not win alone) is told what a stranger is: by hand.
	if (owner === undefined || owner === caller.paneId) return { admitted: false, refusal: `NOT admitted — ${label} was launched by hand; ask the user` };
	if (!snapshot.agents.some((a) => a.pane_id === owner)) return { admitted: false, refusal: `NOT admitted — ${label} was launched by ${owner}, which is gone; ask the user` };
	return { admitted: false, refusal: `NOT admitted — ${label} was launched by ${owner}; ask it to relay, or its orchestrator` };
}

/**
 * The target as the tree has it for what a tool names by pane id (`herdr_keys`, `herdr_run`): the agent seated there — by name first, as herdr resolves it — else the bare pane (a shell, no name). `undefined` when nothing in the tree matches: the tool says «does not exist» as before, nothing is asked here.
 */
export function reachTargetOf(snapshot: SessionSnapshot, target: string): ReachTarget | undefined {
	const agent = snapshot.agents.find((a) => a.name === target) ?? snapshot.agents.find((a) => a.pane_id === target);
	if (agent) return { pane_id: agent.pane_id, name: agent.name ?? "", cwd: agent.cwd };
	const pane = snapshot.panes.find((p) => p.pane_id === target);
	return pane ? { pane_id: pane.pane_id, name: "", cwd: pane.cwd } : undefined;
}

/** The environment a tool is given: the pi's env (`HERDR_PANE_ID` is the caller) and the admission's sources (`cwd`, `cacheRoot`, `ownPanes` — `SendEnv` / `AskEnv`). */
export interface ReachEnv {
	env: Record<string, string | undefined>;
	cwd?: string;
	cacheRoot?: string;
	ownPanes?: readonly string[];
}

/**
 * The admission question as a mutating tool asks it (NUT-191 on `herdr_send`, NUT-192 on `herdr_ask`): the caller is read from the environment — never an argument — the session files
 * are read now, and a refusal is the error of the call under `what` (`herdr_send to "x"`): one line, nothing typed, nothing asked of the target. Returns when admitted.
 */
export function admitOrThrow(env: ReachEnv, target: ReachTarget, snapshot: SessionSnapshot, what: string): void {
	const caller = { paneId: (env.env.HERDR_PANE_ID ?? "").trim(), cwd: env.cwd ?? process.cwd(), ownPanes: env.ownPanes };
	const admission = mayReach(caller, target, readSessionRecords(env.cacheRoot), snapshot);
	if (!admission.admitted) throw HerdrToolsError.validation(what, admission.refusal);
}

/** Rule (3): `launcher`'s file holds a record (live or `gone`) for the agent seated at `paneId` now. */
function launchedBy(sessions: readonly SessionRecords[], launcher: string, paneId: string): boolean {
	const file = sessions.find((s) => s.paneId === launcher);
	return file !== undefined && file.records.some((r) => r.status !== "closed" && r.paneId === paneId);
}

/** How a file holds the target, best first: the pane it sits in now (a launch record, then an opening), then its name. */
const HOLD_PANE = 0;
const HOLD_OPENING = 1;
const HOLD_NAME = 2;

/** The session whose file holds the target — the file that names the pane it sits in now wins over one that only carries its name (a stale record, NUT-64); the first in order on a tie. */
function ownerOf(sessions: readonly SessionRecords[], target: ReachTarget): string | undefined {
	let best: { paneId: string; rank: number } | undefined;
	for (const session of sessions) {
		const rank = holdRank(session, target);
		if (rank !== undefined && (best === undefined || rank < best.rank)) best = { paneId: session.paneId, rank };
	}
	return best?.paneId;
}

function holdRank(session: SessionRecords, target: ReachTarget): number | undefined {
	if (session.records.some((r) => r.status !== "closed" && r.paneId === target.pane_id)) return HOLD_PANE;
	if (session.openings.some((o) => o.status === "live" && (o.paneId === target.pane_id || o.panes.some((p) => p.paneId === target.pane_id)))) return HOLD_OPENING;
	// By name alone only through the cwd too: a launch moved by hand keeps its cwd. A stale record of a reused name in another cwd admits nobody; one in the same cwd is the launcher's relaunch (its worker back in its own worktree) — admitted as the single name holder, tolerable.
	if (target.name && session.records.some((r) => r.status !== "closed" && r.name === target.name && seated(r.cwd, target.cwd))) return HOLD_NAME;
	return undefined;
}

/** Rule (2): the two cwds name one directory — real paths where they exist (symlinks resolved), normalized where they do not; never without both. */
function seated(a: string | null | undefined, b: string | null | undefined): boolean {
	if (!a || a.trim() === "" || !b || b.trim() === "") return false;
	return real(a) === real(b);
}

function real(p: string): string {
	try {
		return realpathSync.native(p);
	} catch {
		return resolve(p);
	}
}
