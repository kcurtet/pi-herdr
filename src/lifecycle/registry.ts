/**
 * Registry of this session's dispatches (spec §6.1): in memory, and durable
 * through a `RegistryStore` — every mutation that matters goes through here, so
 * the two write points are the registry's own: `add` (the dispatch registered,
 * or left live by a failed rollback) and `markClosed` (settle, close, gone,
 * shutdown). Keyed by agent name; the lifecycle finds records by pane.
 *
 * Task ids are `hd-<n>`: `reserveTaskId()` reads the maximum issued so far and
 * bumps it in the SAME synchronous block, so two concurrent dispatches can never
 * share an id. A dispatch that fails after reserving leaves a gap, never a dup.
 * Agent names work the same way (`reserveName` when the name is resolved,
 * released on rollback): two concurrent dispatches never share a name either.
 */
import type { Topology } from "../herdr-types.ts";

export interface DispatchRecord {
	agent: string;
	taskId: string;
	topology: Topology;
	/** What gets closed: tab_id | pane_id | workspace_id, by topology. */
	targetId: string;
	paneId: string;
	tabId: string;
	workspaceId: string;
	cwd: string;
	keepOpen: boolean;
	createdAt: number;
	status: "live" | "closed";
	kind: string;
	/** First line of the task (spec §6.1). */
	title: string;
	/** Set when the dispatch works in its own worktree (#38); cleaned up when the dispatch ends. */
	worktree?: WorktreeRef;
	/** The setup command that ran in the worktree before the agent (#38). */
	setupCommand?: string;
}

/** Native herdr worktree a dispatched agent works in (spec §5.3, built by #38). */
export interface WorktreeRef {
	repo: string;
	dir: string;
	branch: string;
}

/**
 * Durable half of the registry (spec §6.1): what a resume reads back. index.ts
 * implements it with `pi.appendEntry`; the reader of the session branch is
 * `restoreRegistry` (persist.ts). Implementations get copies: later changes to
 * a record never rewrite an entry already written.
 */
export interface RegistryStore {
	/** A dispatch was registered, or its record changed (its location on resume). */
	appendOpened(record: DispatchRecord): void;
	/** A dispatch was closed. */
	appendClosed(agent: string): void;
}

/** What gets closed for a topology: the id of what the dispatch created (same rule on resume). */
export function targetFor(topology: Topology, ids: { paneId: string; tabId: string; workspaceId: string }): string {
	return topology === "tab" ? ids.tabId : topology === "pane" ? ids.paneId : ids.workspaceId;
}

export type CloseOutcome =
	/** `notes`: what became of the dispatch's worktree (#38) — only when there was one to clean up. */
	| { name: string; outcome: "closed"; topology: Topology; targetId: string; notes?: string[] }
	| { name: string; outcome: "already-closed" }
	/** `notes`: what became of the worktree (#38) before the close was tried — only when there was one. */
	| { name: string; outcome: "close-failed"; error: string; notes?: string[] }
	| { name: string; outcome: "unknown"; live: string[] };

export class DispatchRegistry {
	private readonly byName = new Map<string, DispatchRecord>();
	/** Max task id handed out, including reservations whose record never arrived. */
	private issued = 0;
	/** Names taken by dispatches that resolved one but have neither registered nor rolled back yet. */
	private readonly reserved = new Set<string>();
	/** Explicit field, not a parameter property: the extension also loads with Node's own type stripping (strip-only mode refuses them). */
	private readonly store: RegistryStore | undefined;

	constructor(store?: RegistryStore) {
		this.store = store;
	}

	/** `hd-<n>`, reserved synchronously. */
	reserveTaskId(): string {
		this.issued += 1;
		return `hd-${this.issued}`;
	}

	add(rec: DispatchRecord): void {
		this.reserved.delete(rec.agent);
		this.byName.set(rec.agent, rec);
		this.store?.appendOpened({ ...rec });
	}

	/**
	 * A record restored from the session (resume): adopted as written, never written
	 * again. The task-id counter follows, so a new dispatch never repeats a restored id.
	 */
	adopt(rec: DispatchRecord): void {
		this.byName.set(rec.agent, { ...rec });
		const n = /^hd-(\d+)$/.exec(rec.taskId);
		if (n) this.issued = Math.max(this.issued, Number(n[1]));
	}

	adoptAll(records: readonly DispatchRecord[]): void {
		for (const rec of records) this.adopt(rec);
	}

	/** Takes a name for a dispatch in flight, synchronously: concurrent dispatches see it as live. */
	reserveName(name: string): void {
		this.reserved.add(name);
	}

	/** A dispatch that failed before registering (and whose topology was closed) gives its name back. */
	releaseName(name: string): void {
		this.reserved.delete(name);
	}

	get(name: string): DispatchRecord | undefined {
		return this.byName.get(name);
	}

	/** Live records of a pane (several when a dispatched pane was reused; normally one). */
	byPane(paneId: string): DispatchRecord[] {
		return this.live().filter((r) => r.paneId === paneId);
	}

	live(): DispatchRecord[] {
		return [...this.byName.values()].filter((r) => r.status === "live");
	}

	/** Live dispatch names + names reserved by dispatches in flight (what a new dispatch may not take). */
	liveNames(): Set<string> {
		return new Set([...this.reserved, ...this.live().map((r) => r.agent)]);
	}

	/** A dispatch by agent name, or the live one on that pane; undefined when neither. */
	findByPane(target: string): DispatchRecord | undefined {
		return this.byName.get(target) ?? this.live().find((r) => r.paneId === target);
	}

	/** Live → closed, written once; a record already closed is left alone (no second close entry). */
	markClosed(name: string): DispatchRecord | undefined {
		const rec = this.byName.get(name);
		if (!rec || rec.status === "closed") return rec;
		rec.status = "closed";
		this.store?.appendClosed(name);
		return rec;
	}

	/**
	 * The agent lives elsewhere than its record says (a resume found it on another
	 * pane): its location — and with it what gets closed — follows the agent, and
	 * the record is written again. A no-op when nothing changed.
	 */
	relocate(name: string, at: { paneId: string; tabId: string; workspaceId: string }): DispatchRecord | undefined {
		const rec = this.byName.get(name);
		if (!rec || (rec.paneId === at.paneId && rec.tabId === at.tabId && rec.workspaceId === at.workspaceId)) return rec;
		const next: DispatchRecord = { ...rec, ...at, targetId: targetFor(rec.topology, at) };
		this.byName.set(name, next);
		this.store?.appendOpened({ ...next });
		return next;
	}
}
