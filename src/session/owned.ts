/**
 * Panes this session created WITHOUT an agent (#37): what `herdr_open` opened and
 * the throwaway panes of `herdr_run`. Sibling of the launch registry
 * (launches.ts): those records carry an agent; these carry only what `herdr_close`
 * needs to close them without `force` — what was created (`topology` + `targetId`) and where it is.
 *
 * The panes a workspace / tab opening holds are recorded with it since NUT-150 — the one `herdr_open`
 * leaves, and those `herdr_layout split` creates inside it (`{ paneId, origin }`) — so `herdr_close`
 * closes one of them by its pane id, alone. A cross-workspace move renumbers a pane and the record
 * follows (`recordMove`); a close forgets it (`forgetPane`).
 *
 * The openings outlive the instance like the launches do (NUT-169): written to the same launch file
 * (launch-store.ts, the `openings` key next to `records`) on every change, re-adopted at load
 * (readopt.ts) — a pane herdr no longer has is dropped there, nothing to clean. The run panes are
 * memory only: throwaway by design, they are never written.
 */
import type { OpeningStore } from "./launch-store.ts";
import type { PaneInfo, Topology } from "../herdr-types.ts";

export type OwnedKind = "opening" | "run";

/** NUT-150: a pane this session created inside an opened workspace / tab. `open`: the one `herdr_open` left; `split`: one of `herdr_layout split`. */
export interface PaneOpening {
	paneId: string;
	origin: "open" | "split";
}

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
	/** NUT-150: the panes this session created inside a workspace / tab opening — each closable alone, by its pane id. Empty for a pane opening (the record IS the pane) and for a run pane. */
	panes: PaneOpening[];
	status: "live" | "closed";
}

/** A recorded pane with the opening that holds it. */
export interface PaneOfOpening {
	rec: OwnedRecord;
	pane: PaneOpening;
}

export class OwnedRegistry {
	private readonly records: OwnedRecord[] = [];
	private store: OpeningStore | undefined;

	/** With a store (NUT-150) the live openings the file holds are the registry's from the start, and every change below is written through it. (No parameter property: Node's type stripping refuses them.) */
	constructor(store?: OpeningStore) {
		this.store = store;
		this.records.push(...(store?.loadOpenings() ?? []));
	}

	/** The live openings to the store, if any: what survives this instance. */
	private persist(): void {
		this.store?.saveOpenings(this.live().filter((r) => r.kind === "opening"));
	}

	/**
	 * NUT-169: the session is ending (a `/reload`, a quit) — the store is let go, as the launch registry lets go of
	 * its own. What this instance still runs after that must not rewrite the file under the instance that replaces it.
	 */
	detach(): void {
		this.store = undefined;
	}

	add(rec: Omit<OwnedRecord, "status" | "panes"> & { panes?: PaneOpening[] }): OwnedRecord {
		const full: OwnedRecord = { ...rec, panes: [...(rec.panes ?? [])], status: "live" };
		this.records.push(full);
		this.persist();
		return full;
	}

	/** NUT-150: a pane this session created inside a workspace / tab opening. */
	addPane(rec: OwnedRecord, pane: PaneOpening): void {
		if (rec.panes.some((p) => p.paneId === pane.paneId)) return;
		rec.panes.push(pane);
		this.persist();
	}

	/** NUT-150: the pane is gone from herdr (closed by this session, or by hand) — the opening forgets it. */
	forgetPane(rec: OwnedRecord, paneId: string): void {
		rec.panes = rec.panes.filter((p) => p.paneId !== paneId);
		this.persist();
	}

	/**
	 * NUT-150: `herdr_layout move` of a recorded pane — herdr renumbers a pane that crosses workspaces, and the record
	 * follows: the pane is recorded under its new id. A reply without the new id leaves the record as it was and
	 * the result says so as `{ kind: "kept", oldPaneId }` for the caller to word (`undefined`: nothing to say — the
	 * pane is not recorded, did not move, or was updated). No prose here: the session layer carries none.
	 */
	recordMove(oldPaneId: string, moved: { changed: boolean; paneId: string | undefined }): { kind: "kept"; oldPaneId: string } | undefined {
		const found = this.findPane(oldPaneId);
		if (!found || !moved.changed) return undefined;
		if (moved.paneId === undefined || moved.paneId === "") return { kind: "kept", oldPaneId };
		if (moved.paneId !== oldPaneId) {
			found.pane.paneId = moved.paneId;
			this.persist();
		}
		return undefined;
	}

	/**
	 * The live record `target` names: what it created (its target id — or its pane for a pane opening), then,
	 * for a tab/workspace opening, its tab or its workspace. A pane inside a tab/workspace opening is NEVER
	 * matched here: by its pane id it closes alone (`findPane`, NUT-150). A pane opening is never matched by the
	 * tab or workspace that contains it: closing those is the generic close's business (it refuses what holds this
	 * session's pane).
	 */
	find(target: string): OwnedRecord | undefined {
		const live = this.live();
		const created = live.find((r) => r.targetId === target || (r.topology === "pane" && r.paneId === target));
		if (created) return created;
		return live.find((r) => r.topology !== "pane" && (r.tabId === target || r.workspaceId === target));
	}

	/** NUT-150: the recorded pane `paneId` and the opening that holds it, if this session created it inside one. */
	findPane(paneId: string): PaneOfOpening | undefined {
		for (const rec of this.live()) {
			if (rec.topology === "pane") continue;
			const pane = rec.panes.find((p) => p.paneId === paneId);
			if (pane) return { rec, pane };
		}
		return undefined;
	}

	/** NUT-150: whether this session holds any workspace / tab opening — the panes of which a `split` may be recorded with. */
	hasOpenings(): boolean {
		return this.live().some((r) => r.topology !== "pane");
	}

	/** NUT-150: the live workspace / tab opening that holds the pane (as the snapshot has it) — its workspace, and for a tab its tab too. */
	openingContaining(pane: Pick<PaneInfo, "workspace_id" | "tab_id">): OwnedRecord | undefined {
		return this.live().find((r) => r.topology !== "pane" && r.workspaceId === pane.workspace_id && (r.topology === "workspace" || r.tabId === pane.tab_id));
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
		this.persist();
	}
}
