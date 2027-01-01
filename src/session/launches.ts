/**
 * What this session launched with `herdr_launch` (#56; spec D2, D16): one record per
 * agent — its name and where it lives. Nothing waits for it. The record lives in memory
 * for the session, so that `herdr_close` can close it by name without `force` and
 * `herdr_status` can hint who launched it — and, since NUT-169, in the session's launch file
 * (launch-store.ts): every change is written through, and the instance that replaces this
 * one after a `/reload` adopts them all (readopt.ts) — the agents still listed watched again,
 * the gone ones kept `gone`, closable by name.
 *
 * Sibling of the owned registry (owned.ts): these records carry an agent without a
 * lifecycle of their own — the watcher (src/watcher) follows the prompted ones until they
 * settle. The owned registry's openings share the same file since NUT-150 (its `openings`
 * key, one loader); its run panes are still memory only (#65).
 */
import { rmSync } from "node:fs";
import type { Topology } from "../herdr-types.ts";
import type { LaunchStore } from "./launch-store.ts";

/** What gets closed by topology: the tab, the pane or the workspace — the one place (launch and its registry, #65). */
export function targetFor(topology: Topology, ids: { paneId: string; tabId: string; workspaceId: string }): string {
	return topology === "tab" ? ids.tabId : topology === "pane" ? ids.paneId : ids.workspaceId;
}

export interface LaunchRecord {
	/** The agent's name in herdr. */
	name: string;
	/** What gets closed: tab_id | pane_id | workspace_id, by topology. */
	topology: Topology;
	targetId: string;
	paneId: string;
	/** NUT-64: the pane it was in before the last move — a stale pane id (`herdr_run` on the old one) is answered MOVED, never «no existe». */
	previousPaneId?: string;
	tabId: string;
	workspaceId: string;
	cwd: string;
	/** A worktree launch (#59): its branch — the name again, no prefix. */
	branch?: string;
	/** NUT-151 (D2): the workspace herdr opened for the REPOSITORY when `worktree.create` met a repo it did not know (label = repo name, a bare pane) — closed at cleanup only while nothing lives in it. Absent when none opened or the diff could not be read. */
	repoWorkspaceId?: string;
	/** NUT-149: the agent joined the worktree of the live launch named here (a tab in its workspace): the worktree is not this record's to remove, and its owner's close spares it while this record is live. */
	sharedWith?: string;
	/** #94: the branch it was born from (D7's rule at close: removed only when merged into it). */
	base?: string;
	/** The main checkout of the repository (`--git-common-dir`'s parent) as known at launch: where the branch can be deleted once the worktree is gone. */
	mainCheckout?: string;
	/** #69: why a live record has no location — herdr ran the creation but answered malformed without the id of what was asked; the topology may exist. NUT-149: a located record says where a shared-worktree agent went. */
	note?: string;
	/** NUT-187: the file under the cache root its appended system prompt was written to (the child got the path; pi reads it) — removed when the record closes, by whichever instance does. Absent without a prompt, and when the user gave a path of their own (never touched). */
	promptFile?: string;
	/** #92: its task was submitted — working from the start for the watcher. */
	prompted?: boolean;
	/** #92: when the prompt went (ms) — the watcher's clock starts there, not at the first poll. */
	promptedAt?: number;
	/** #92: `timeout` on the launch — the watcher's clock while the agent works. */
	timeoutMs?: number;
	/** #92: `close` on the launch — a clean settle closes what was launched. */
	close?: boolean;
	/** NUT-237: the agent's kind at launch (default pi) — only pi is revived: a record of another kind names it and is refused. */
	kind?: string;
	/** NUT-237: a record written by `herdr_revive` over a worktree's dead record — it carries the branch, but its rollback only closes the pane it opened: the worktree existed before it. */
	revived?: boolean;
	/** NUT-245: the agent started in a pane that existed before the record (a revive in the dead one): the rollback of that launch closes nothing. */
	reusedPane?: boolean;
	/** NUT-237: the id pi was opened with (`--session-id <id>`), for `herdr_revive` to resume it; absent for a kind ≠ pi and on records older than this. */
	sessionId?: string;
	/** NUT-237: the argv the agent was started with (after the kind's binary) — what a revive reuses, so the role's flags come back with the session. */
	piArgs?: string[];
	/** NUT-237: the dead run's child carried this extension (its task had the mailbox trailer) — what a revived run's task gets too. */
	carriesSelf?: boolean;
	/** NUT-246: the run the watcher follows — bumped when a settled agent gets a new turn on this same record (`herdr_revive`), so the watch is armed again from the prompt. */
	run?: number;
	createdAt: number;
	/** `live`: followed by the watcher and closable. `gone` (NUT-169): herdr no longer has the agent — the watcher never polls it again, but it stays this session's, closable by name without `force`, so its worktree and workspace go through `herdr_close`. `closing` (NUT-204): `herdr_close`'s removal step is out — never polled, never told GONE (the pane is going away on purpose), a second close waits for the first; written as such but never launched: the load makes it `live` again and names it in its report (`closingAtLoad`), for `herdr_close` to finish. `closed`: ended. */
	status: "live" | "closing" | "gone" | "closed";
}

export class LaunchRegistry {
	private readonly records: LaunchRecord[] = [];
	private store: LaunchStore | undefined;

	/** With a store (NUT-169) the live records it holds are the registry's from the start, and every change below is written through it. (No parameter property: Node's type stripping refuses them.) */
	/** NUT-204: the records the file found `closing` (a `/reload` mid-close) — live again here, named by the load's report so `herdr_close` finishes them. */
	readonly closingAtLoad: string[] = [];

	constructor(store?: LaunchStore) {
		this.store = store;
		const loaded = store?.load() ?? [];
		// NUT-204: `closing` is a session status, never launchable — the step that was out died with the previous instance; the record is live (or gone, readopt judges) and closable again.
		for (const rec of loaded) {
			if (rec.status !== "closing") continue;
			rec.status = "live";
			this.closingAtLoad.push(rec.name);
		}
		this.records.push(...loaded);
	}

	/** The live records to the store, if any: what survives this instance. */
	private persist(): void {
		this.store?.save(this.live());
	}

	/**
	 * NUT-169: the session is ending (a `/reload`, a quit) — the store is let go. What this instance still runs
	 * after that (a watcher's close in flight, `session_shutdown` being after `stop()` for it) must not write:
	 * its rewrite would drop what the instance that replaces this one adds meanwhile, and that would be lost
	 * at the NEXT reload. The registry goes on in memory; the file keeps what it had.
	 */
	detach(): void {
		this.store = undefined;
	}

	/** Reserved before anything is created (the name is taken synchronously): its location arrives with `markCreated`. */
	add(rec: Omit<LaunchRecord, "status" | "targetId" | "paneId" | "tabId" | "workspaceId">): LaunchRecord {
		const full: LaunchRecord = { ...rec, targetId: "", paneId: "", tabId: "", workspaceId: "", status: "live" };
		this.records.push(full);
		this.persist();
		return full;
	}

	private settling: Promise<unknown> = Promise.resolve();

	/**
	 * NUT-181: `step` runs one at a time across the launches of this session, in call order. A name is free only while nobody
	 * else takes it, and a worktree's is decided through awaited git calls — so the stretch from the first of them to `add`
	 * (the reservation) is queued here: a sibling launch in the same message resolves its name against a registry that already
	 * holds the previous one, and gets `-2` instead of the same branch, directory and agent name.
	 */
	async oneAtATime<T>(step: () => Promise<T>): Promise<T> {
		const run = this.settling.then(step);
		this.settling = run.catch(() => undefined);
		return run;
	}

	/** Where herdr put it (the creation's answer): what `herdr_close` closes follows the topology. */
	markCreated(rec: LaunchRecord, created: { paneId: string; tabId: string; workspaceId: string }): void {
		Object.assign(rec, created, { targetId: targetFor(rec.topology, created) });
		this.persist();
	}

	/** #69: the creation ran but its answer gave no id for what was asked: the record stays live, without a location, the error in its note — `herdr_close` resolves it by name. */
	markUnlocated(rec: LaunchRecord, note: string): void {
		rec.note = note;
		this.persist();
	}

	/** #92: the prompt went (`at`, ms) — the record is working from there, the watcher's clock starts at it — or did not (a refused prompt: un-prompted, un-stamped). */
	markPrompted(rec: LaunchRecord, at: number | undefined): void {
		rec.prompted = at !== undefined;
		if (at !== undefined) rec.promptedAt = at;
		this.persist();
	}

	/** NUT-246: a new turn on a live record (a settled agent revived in its pane): the clock is the call's, and the run counter tells the watcher to seed again — a turn shorter than the poll is still seen as a settle. */
	markTurn(rec: LaunchRecord, at: number, timeoutMs: number | undefined): void {
		rec.prompted = true;
		rec.promptedAt = at;
		rec.timeoutMs = timeoutMs;
		rec.run = (rec.run ?? 0) + 1;
		this.persist();
	}

	/** NUT-237: the argv the agent was started with, once final — what a revive reuses. */
	markPiArgs(rec: LaunchRecord, args: readonly string[], carriesSelf: boolean): void {
		rec.piArgs = [...args];
		rec.carriesSelf = carriesSelf;
		this.persist();
	}

	/**
	 * NUT-237: a dead record makes room for the revive that takes its name — ended like a close, but its prompt file stays (the revived
	 * agent's argv still names it; the new record adopts it). Undone by `unreplace` when the revive fails, so a retry finds the record.
	 */
	replace(rec: LaunchRecord): void {
		if (rec.status === "closed") return;
		rec.status = "closed";
		this.persist();
	}

	unreplace(rec: LaunchRecord, was: "live" | "gone"): void {
		rec.status = was;
		this.persist();
	}

	/** NUT-237: the record `name` ended (closed, still in memory until the instance goes) — what a revive refuses with what it knows of the end; `undefined` when the name has no closed record. */
	closed(name: string): LaunchRecord | undefined {
		return this.records.find((r) => r.name === name && r.status === "closed");
	}

	/** NUT-187: the file the prompt text was written to — in the record, so the instance that closes it after a `/reload` finds it too. */
	markPromptFile(rec: LaunchRecord, file: string): void {
		rec.promptFile = file;
		this.persist();
	}

	/** NUT-151 (D2): the workspace herdr opened for the repository — closed at cleanup only while nothing lives in it. */
	markRepoWorkspace(rec: LaunchRecord, workspaceId: string): void {
		rec.repoWorkspaceId = workspaceId;
		this.persist();
	}

	/** #69: the live record named `target` whose creation answered malformed without its id — it may exist in herdr under its name. */
	unlocated(target: string): LaunchRecord | undefined {
		return this.live().find((r) => r.name === target && this.isUnlocated(r));
	}

	/** #69 (m2): every unlocated live record of that topology — the candidates a close by id may end (`herdr_close` says which). */
	unlocatedOf(topology: Topology): LaunchRecord[] {
		return this.live().filter((r) => r.topology === topology && this.isUnlocated(r));
	}

	/** #69: no location and an error in its note — herdr_close resolves it by its label, never by an id. */
	isUnlocated(r: LaunchRecord): boolean {
		return r.targetId === "" && r.note !== undefined;
	}

	/**
	 * The live record `target` names: the agent's name, its pane, or — for a tab or
	 * workspace launch — anything inside what it created. A pane launch is never matched
	 * by the tab or workspace that contains it (same rule as an owned opening). A record
	 * still without its location (between `add` and `markCreated`: its creation is in
	 * flight) is skipped — nothing in herdr can be closed yet (`pending` says so).
	 */
	find(target: string): LaunchRecord | undefined {
		const live = this.live().filter((r) => r.targetId !== "");
		const mine = live.find((r) => r.name === target || r.targetId === target || (r.topology === "pane" && r.paneId === target));
		if (mine) return mine;
		return live.find((r) => r.topology !== "pane" && (r.tabId === target || r.workspaceId === target || r.paneId === target));
	}

	/** NUT-149: the live records that joined `owner`'s worktree — the ones its close must not take down with it. */
	sharingWith(owner: LaunchRecord): LaunchRecord[] {
		return this.live().filter((r) => r !== owner && r.sharedWith === owner.name);
	}

	/** True while the live record named `target` is still being created: it has no location yet and no note (`unlocated`), so there is nothing to close. */
	pending(target: string): boolean {
		return this.live().some((r) => r.name === target && r.targetId === "" && r.note === undefined);
	}

	/** Everything this session still owns — `live` and `gone` alike (a gone agent's record is still closable, its name still taken): what `herdr_close` resolves, what the store writes, what `herdr_status` hints. */
	live(): LaunchRecord[] {
		return this.records.filter((r) => r.status !== "closed");
	}

	/** NUT-169: herdr no longer has the agent (the watcher's GONE, or the load finding nobody by that name) — never polled again, still closable, and written so the next instance knows both. A record a close ended meanwhile stays closed (readopt guards the same way). */
	markGone(rec: LaunchRecord): void {
		if (rec.status === "closed") return;
		rec.status = "gone";
		this.persist();
	}

	/** NUT-204: `herdr_close` begins the removal of what the record owns — the watcher stops following it (a pane that is disappearing on purpose is never `GONE`); a closed record is left alone. */
	markClosing(rec: LaunchRecord): void {
		if (rec.status === "closed") return;
		rec.status = "closing";
		this.persist();
	}

	/** NUT-204: the close did not end the record (refused, kept) — it is what it was before, `live` or `gone`, closable again. */
	markNotClosed(rec: LaunchRecord, was: "live" | "gone"): void {
		if (rec.status !== "closing") return;
		rec.status = was;
		this.persist();
	}

	/**
	 * NUT-64: herdr answered the agent at another pane or tab — `herdr_layout move` renumbers a pane that crosses workspaces and
	 * keeps the id inside one. The
	 * record follows, written: `herdr_status` marks it and `herdr_close` by name finds it where it is now. What a plain
	 * launch closes becomes the pane it is in (what herdr empties with it is herdr's to report, never a tab or a
	 * workspace of somebody else's); a worktree launch keeps its worktree's workspace as what it closes (D7's cleanup
	 * needs it): only the pane follows.
	 */
	markMoved(rec: LaunchRecord, where: { paneId: string; tabId: string; workspaceId: string }): void {
		rec.previousPaneId = rec.paneId;
		if (rec.branch === undefined) Object.assign(rec, where, { topology: "pane", targetId: where.paneId });
		else rec.paneId = where.paneId;
		this.persist();
	}

	markClosed(rec: LaunchRecord): void {
		// NUT-187: the prompt file goes with the record — this record's alone (a path of the user's own was never recorded here).
		if (rec.promptFile !== undefined) {
			try {
				rmSync(rec.promptFile, { force: true });
			} catch {
				// Swallowed on purpose: a file that cannot be removed is no reason for a close to fail — a few KB under the cache root.
			}
			rec.promptFile = undefined;
		}
		rec.status = "closed";
		this.persist();
	}
}
