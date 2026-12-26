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

	/** The live record that `target` names or is inside of: pane, tab or workspace id, or target id. */
	find(target: string): OwnedRecord | undefined {
		return this.live().find((r) => r.paneId === target || r.tabId === target || r.workspaceId === target || r.targetId === target);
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
