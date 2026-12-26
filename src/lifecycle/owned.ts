/**
 * Panes this session created WITHOUT an agent (#37): what `herdr_open` opened and
 * the throwaway panes of `herdr_run`. Sibling of the dispatch registry
 * (lifecycle/registry.ts): those records carry an agent and a lifecycle; these
 * carry only what `herdr_close` needs to close them without `force` — what was
 * created (`topology` + `targetId`) and where it is.
 *
 * Memory only, like the watches of #35: nothing is persisted in the session. After a
 * resume these panes are visible in herdr_status but no longer "ours": closing them
 * takes `force:true` (ruling pending on #37).
 */
import type { Topology } from "../herdr-types.ts";

export type OwnedKind = "opening" | "run";

export interface OwnedRecord {
	kind: OwnedKind;
	/** What gets closed: tab_id | pane_id | workspace_id, by topology. */
	topology: Topology;
	targetId: string;
	paneId: string;
	tabId: string;
	workspaceId: string;
	label: string;
	cwd: string;
	createdAt: number;
	status: "live" | "closed";
}

export class OwnedRegistry {
	private readonly records: OwnedRecord[] = [];

	add(rec: Omit<OwnedRecord, "status">): OwnedRecord {
		const full: OwnedRecord = { ...rec, status: "live" };
		this.records.push(full);
		return full;
	}

	/**
	 * The live record `target` names: first what it created (its target id — or its pane for a
	 * pane opening), then, for a tab/workspace opening, anything inside it (its tab, pane or
	 * workspace id). A pane opening is NEVER matched by the tab or workspace that contains it:
	 * closing those is the generic close's business (it refuses what holds this session's pane).
	 */
	find(target: string): OwnedRecord | undefined {
		const live = this.live();
		const created = live.find((r) => r.targetId === target || (r.topology === "pane" && r.paneId === target));
		if (created) return created;
		return live.find((r) => r.topology !== "pane" && (r.tabId === target || r.workspaceId === target || r.paneId === target));
	}

	/** Live records on that pane (an opening whose pane was later reused by a run). */
	byPane(paneId: string): OwnedRecord[] {
		return this.live().filter((r) => r.paneId === paneId);
	}

	live(): OwnedRecord[] {
		return this.records.filter((r) => r.status === "live");
	}

	markClosed(rec: OwnedRecord): void {
		rec.status = "closed";
	}
}
