/**
 * In-memory registry of this session's dispatches (spec §6.1, the in-memory
 * half; persistence and reconcile arrive with #36). Keyed by agent name; the
 * lifecycle finds records by pane.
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
}

export type CloseOutcome =
	| { name: string; outcome: "closed"; topology: Topology; targetId: string }
	| { name: string; outcome: "already-closed" }
	| { name: string; outcome: "close-failed"; error: string }
	| { name: string; outcome: "unknown"; live: string[] };

export class DispatchRegistry {
	private readonly byName = new Map<string, DispatchRecord>();
	/** Max task id handed out, including reservations whose record never arrived. */
	private issued = 0;
	/** Names taken by dispatches that resolved one but have neither registered nor rolled back yet. */
	private readonly reserved = new Set<string>();

	/** `hd-<n>`, reserved synchronously. */
	reserveTaskId(): string {
		let max = this.issued;
		for (const rec of this.byName.values()) {
			const m = /^hd-(\d+)$/.exec(rec.taskId);
			if (m) max = Math.max(max, Number(m[1]));
		}
		this.issued = max + 1;
		return `hd-${this.issued}`;
	}

	add(rec: DispatchRecord): void {
		this.reserved.delete(rec.agent);
		this.byName.set(rec.agent, rec);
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

	markClosed(name: string): DispatchRecord | undefined {
		const rec = this.byName.get(name);
		if (!rec) return undefined;
		rec.status = "closed";
		return rec;
	}
}
