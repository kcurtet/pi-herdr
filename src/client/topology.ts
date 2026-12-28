/**
 * Topology mutations (spec §3): `tab.create`, `pane.split`, `workspace.create`
 * and their closes. Every result is checked on its `type` like the reads.
 * `focus:false` always: the orchestrator never steals the human's focus.
 */
import type { HerdrClient } from "./herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import { isRecord, peek, type Topology } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

/** What a launch or an open created, by topology: what gets closed is `targetId`. */
export interface TopologyTarget {
	topology: Topology;
	/** tab_id | pane_id | workspace_id, by topology. */
	targetId: string;
}

/** The three ids a creation answers with; the launch's own record (the session's registry) keeps them. */
export interface CreatedTopology {
	paneId: string;
	tabId: string;
	workspaceId: string;
}

/**
 * #69: a creation that RAN on herdr's side (the request went through) but answered a shape we cannot
 * parse — a workspace / tab / pane may exist. The error keeps whatever ids the reply did carry, wherever
 * they sat (any of the three may be missing): the caller closes what it can locate instead of assuming
 * nothing was created. Same §10 text as any malformed answer.
 */
export class MalformedCreateError extends HerdrToolsError {
	readonly method: string;
	/** The non-empty ids found in the reply; absent when the reply did not carry them. */
	readonly ids: Partial<CreatedTopology>;

	constructor(method: string, why: string, ids: Partial<CreatedTopology>) {
		super(`herdr ${method} — ${why}`);
		this.name = "MalformedCreateError";
		this.method = method;
		this.ids = ids;
	}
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

type IdKey = "pane_id" | "tab_id" | "workspace_id";

/** Whatever ids a creation's reply carries, wherever they sit (#69): the first non-empty one per key across its holders. */
function carriedIds(result: unknown): Partial<CreatedTopology> {
	const ids: Partial<CreatedTopology> = {};
	if (!isRecord(result)) return ids;
	const take = (holder: unknown, key: IdKey, into: "paneId" | "tabId" | "workspaceId") => {
		const value = isRecord(holder) ? holder[key] : undefined;
		if (ids[into] === undefined && typeof value === "string" && value.length > 0) ids[into] = value;
	};
	for (const holder of [result.workspace, result.tab, result.root_pane, result.pane]) {
		take(holder, "workspace_id", "workspaceId");
		take(holder, "tab_id", "tabId");
		take(holder, "pane_id", "paneId");
	}
	return ids;
}

function malformed(method: string, why: string, result: unknown): MalformedCreateError {
	return new MalformedCreateError(method, why, carriedIds(result));
}

/** A non-empty string field of a creation answer, or a `MalformedCreateError` naming the method and carrying what the reply did have (#69). */
function createdId(holder: Record<string, unknown>, key: IdKey, method: string, result: unknown): string {
	const value = holder[key];
	if (typeof value !== "string" || value.length === 0) throw malformed(method, `respuesta malformada (${key} ausente): ${peek(holder)}`, result);
	return value;
}

function idsOf(method: string, pane: Record<string, unknown>, tab: Record<string, unknown>, result: unknown): CreatedTopology {
	return { paneId: createdId(pane, "pane_id", method, result), tabId: createdId(tab, "tab_id", method, result), workspaceId: createdId(pane, "workspace_id", method, result) };
}

export async function createTab(transport: Transport, opts: CreateTabOptions): Promise<CreatedTopology> {
	const result: unknown = await transport.request("tab.create", { cwd: opts.cwd, label: opts.label, workspace_id: opts.workspaceId, focus: false });
	if (!isRecord(result) || result.type !== "tab_created" || !isRecord(result.tab) || !isRecord(result.root_pane)) {
		throw malformed("tab.create", `respuesta malformada (esperado tab_created.tab + root_pane): ${peek(result)}`, result);
	}
	return idsOf("tab.create", result.root_pane, result.tab, result);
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
		throw malformed("pane.split", `respuesta malformada (esperado pane_info.pane): ${peek(result)}`, result);
	}
	return idsOf("pane.split", result.pane, result.pane, result);
}

export async function createWorkspace(transport: Transport, opts: CreateWorkspaceOptions): Promise<CreatedTopology> {
	const result: unknown = await transport.request("workspace.create", { cwd: opts.cwd, label: opts.label, focus: false });
	if (!isRecord(result) || result.type !== "workspace_created" || !isRecord(result.workspace) || !isRecord(result.tab) || !isRecord(result.root_pane)) {
		throw malformed("workspace.create", `respuesta malformada (esperado workspace_created.workspace + tab + root_pane): ${peek(result)}`, result);
	}
	return { ...idsOf("workspace.create", result.root_pane, result.tab, result), workspaceId: createdId(result.workspace, "workspace_id", "workspace.create", result) };
}

/**
 * tab → in THIS session's workspace; pane → split of THIS session's pane; workspace → a new one
 * labelled with the agent's name. What `herdr_launch` (#56) creates without a worktree.
 */
export async function createTopology(
	client: Pick<HerdrClient, "splitPane" | "createTab" | "createWorkspace">,
	plan: { cwd: string; topology: Topology },
	opts: { name: string; env: Record<string, string | undefined>; label?: string },
): Promise<CreatedTopology> {
	// m1 / D24a: the label asked, or the agent's name.
	const label = opts.label ?? opts.name;
	if (plan.topology === "pane") return client.splitPane({ cwd: plan.cwd, targetPaneId: opts.env.HERDR_PANE_ID ?? "" });
	if (plan.topology === "workspace") return client.createWorkspace({ cwd: plan.cwd, label });
	return client.createTab({ cwd: plan.cwd, label, workspaceId: opts.env.HERDR_WORKSPACE_ID ?? "" });
}

/** The client's three closes behind one `TopologyTarget`. */
export async function closeTopology(
	client: { closeTab(id: string): Promise<void>; closePane(id: string): Promise<void>; closeWorkspace(id: string): Promise<void> },
	target: TopologyTarget,
): Promise<void> {
	if (target.topology === "tab") return client.closeTab(target.targetId);
	if (target.topology === "pane") return client.closePane(target.targetId);
	return client.closeWorkspace(target.targetId);
}

/** What the cleanup rule (D2, NUT-151) reads of a workspace: whether it is still empty. */
export interface WorkspaceSummary {
	id: string;
	tabCount: number;
}

/** `workspace.get` (NUT-151): the workspace's tab count — the cleanup closes a workspace only while it is still empty. */
export async function getWorkspace(transport: Transport, workspaceId: string): Promise<WorkspaceSummary> {
	const result: unknown = await transport.request("workspace.get", { workspace_id: workspaceId });
	if (!isRecord(result) || result.type !== "workspace_info" || !isRecord(result.workspace) || typeof result.workspace.tab_count !== "number") {
		throw HerdrToolsError.validation("herdr workspace.get", `respuesta malformada (esperado workspace_info.workspace.tab_count): ${peek(result)}`);
	}
	return { id: requiredString(result.workspace, "workspace_id", "workspace.get"), tabCount: result.workspace.tab_count };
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

/** A non-empty string field of a creation answer, or a §10 error naming the method (`worktree.create` still: its rollback is not the launch's, #69 leaves it). */
export function requiredString(record: Record<string, unknown>, key: string, method: string): string {
	const value = record[key];
	if (typeof value !== "string" || value.length === 0) {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (${key} ausente): ${peek(record)}`);
	}
	return value;
}
