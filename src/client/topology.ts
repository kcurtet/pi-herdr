/**
 * Topology mutations (spec §3): `tab.create`, `pane.split`, `workspace.create`
 * and their closes. Every result is checked on its `type` like the reads.
 * `focus:false` always: the orchestrator never steals the human's focus.
 */
import type { HerdrClient } from "./herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import { isRecord, peek, type Topology } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

/** What a dispatch created, by topology: what gets closed is `targetId`. */
export interface TopologyTarget {
	topology: Topology;
	/** tab_id | pane_id | workspace_id, by topology. */
	targetId: string;
}

/** The three ids a creation answers with; what the dispatch record keeps. */
export interface CreatedTopology {
	paneId: string;
	tabId: string;
	workspaceId: string;
}

export interface CreateTabOptions {
	cwd: string;
	label: string;
	/** Anchored to the orchestrator's workspace: herdr would otherwise use the focused one. */
	workspaceId: string;
}

export interface SplitPaneOptions {
	/** cwd of the new pane; omitted, herdr copies the split pane's (herdr_layout split). */
	cwd?: string;
	/** Split from the orchestrator's pane (not the focused one). */
	targetPaneId: string;
	direction?: "right" | "down";
	/** Size of the new pane, 0..1 (herdr's default when omitted). */
	ratio?: number;
}

export interface CreateWorkspaceOptions {
	cwd: string;
	label: string;
}

export async function createTab(transport: Transport, opts: CreateTabOptions): Promise<CreatedTopology> {
	const result: unknown = await transport.request("tab.create", { cwd: opts.cwd, label: opts.label, workspace_id: opts.workspaceId, focus: false });
	if (!isRecord(result) || result.type !== "tab_created" || !isRecord(result.tab) || !isRecord(result.root_pane)) {
		throw HerdrToolsError.validation("herdr tab.create", `respuesta malformada (esperado tab_created.tab + root_pane): ${peek(result)}`);
	}
	return idsOf(result.root_pane, result.tab);
}

export async function splitPane(transport: Transport, opts: SplitPaneOptions): Promise<CreatedTopology> {
	const result: unknown = await transport.request("pane.split", {
		direction: opts.direction ?? "right",
		cwd: opts.cwd,
		target_pane_id: opts.targetPaneId,
		focus: false,
		ratio: opts.ratio,
	});
	if (!isRecord(result) || result.type !== "pane_info" || !isRecord(result.pane)) {
		throw HerdrToolsError.validation("herdr pane.split", `respuesta malformada (esperado pane_info.pane): ${peek(result)}`);
	}
	return { paneId: requiredString(result.pane, "pane_id", "pane.split"), tabId: requiredString(result.pane, "tab_id", "pane.split"), workspaceId: requiredString(result.pane, "workspace_id", "pane.split") };
}

export async function createWorkspace(transport: Transport, opts: CreateWorkspaceOptions): Promise<CreatedTopology> {
	const result: unknown = await transport.request("workspace.create", { cwd: opts.cwd, label: opts.label, focus: false });
	if (!isRecord(result) || result.type !== "workspace_created" || !isRecord(result.workspace) || !isRecord(result.tab) || !isRecord(result.root_pane)) {
		throw HerdrToolsError.validation("herdr workspace.create", `respuesta malformada (esperado workspace_created.workspace + tab + root_pane): ${peek(result)}`);
	}
	return { ...idsOf(result.root_pane, result.tab), workspaceId: requiredString(result.workspace, "workspace_id", "workspace.create") };
}

/**
 * tab → in THIS session's workspace; pane → split of THIS session's pane; workspace → a new one
 * labelled with the agent's name. What `herdr_dispatch` and `herdr_launch` (#56) create without a worktree.
 */
export async function createTopology(
	client: Pick<HerdrClient, "splitPane" | "createTab" | "createWorkspace">,
	plan: { cwd: string; topology: Topology },
	opts: { name: string; env: Record<string, string | undefined> },
): Promise<CreatedTopology> {
	if (plan.topology === "pane") return client.splitPane({ cwd: plan.cwd, targetPaneId: opts.env.HERDR_PANE_ID ?? "" });
	if (plan.topology === "workspace") return client.createWorkspace({ cwd: plan.cwd, label: opts.name });
	return client.createTab({ cwd: plan.cwd, label: opts.name, workspaceId: opts.env.HERDR_WORKSPACE_ID ?? "" });
}

/** The client's three closes behind one name (a dispatch record is a `TopologyTarget`). */
export async function closeTopology(
	client: { closeTab(id: string): Promise<void>; closePane(id: string): Promise<void>; closeWorkspace(id: string): Promise<void> },
	target: TopologyTarget,
): Promise<void> {
	if (target.topology === "tab") return client.closeTab(target.targetId);
	if (target.topology === "pane") return client.closePane(target.targetId);
	return client.closeWorkspace(target.targetId);
}

/** herdr's codes when the tab / pane / workspace to close is already gone (closed by hand, herdr restarted). */
export const TARGET_NOT_FOUND: ReadonlySet<string> = new Set(["pane_not_found", "tab_not_found", "workspace_not_found"]);

/** Whether a failed close means "nothing left to close" rather than "still open". */
export function targetAlreadyGone(err: unknown): boolean {
	return err instanceof HerdrMethodError && TARGET_NOT_FOUND.has(err.code);
}

/** Closes answer `{type:"ok"}`; anything else is surfaced, never assumed closed. */
export async function closeTarget(transport: Transport, target: { topology: "tab" | "pane" | "workspace"; id: string }): Promise<void> {
	const params = target.topology === "tab" ? { tab_id: target.id } : target.topology === "pane" ? { pane_id: target.id } : { workspace_id: target.id };
	const method = `${target.topology}.close`;
	const result: unknown = await transport.request(method, params);
	if (!isRecord(result) || result.type !== "ok") {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (esperado ok): ${peek(result)}`);
	}
}

function idsOf(pane: Record<string, unknown>, tab: Record<string, unknown>): CreatedTopology {
	return { paneId: requiredString(pane, "pane_id", "create"), tabId: requiredString(tab, "tab_id", "create"), workspaceId: requiredString(pane, "workspace_id", "create") };
}

/** A non-empty string field of a creation answer, or a §10 error naming the method. */
export function requiredString(record: Record<string, unknown>, key: string, method: string): string {
	const value = record[key];
	if (typeof value !== "string" || value.length === 0) {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (${key} ausente): ${peek(record)}`);
	}
	return value;
}
