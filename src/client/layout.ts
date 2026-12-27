/**
 * Layout mutations (spec D10, herdr 0.9.5): `pane.move`, `pane.swap`, `pane.resize`, `pane.zoom`, the
 * renames and the focuses. Every result is checked on its `type` like the reads. `focus:false` whenever the
 * request has the field: the orchestrator never steals the human's focus (a zoom focuses its pane by itself).
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, peek, type PaneInfo, type TabInfo, type WorkspaceInfo } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";

/** Where a pane goes (`pane.move.destination`): beside the panes of an existing tab, or into a new tab. */
export type PaneMoveDestination = TabMoveDestination | { type: "new_tab"; workspace_id?: string; label?: string };
export interface TabMoveDestination {
	type: "tab";
	tab_id: string;
	split: "right" | "down";
	/** Beside this pane of the destination tab (an id: a name is resolved before, by the intent). */
	target_pane_id?: string;
	ratio?: number;
}

/** What `pane_move.move_result` carries (verified live): the pane AS IT IS NOW (a cross-workspace move renumbers it). */
export interface PaneMoveResult {
	changed: boolean;
	pane: PaneInfo;
	previousPaneId: string | undefined;
	previousTabId: string | undefined;
	createdTab: TabInfo | undefined;
	createdWorkspace: WorkspaceInfo | undefined;
	/** Set when the move emptied that tab / workspace: herdr closed it. */
	closedTabId: string | undefined;
	closedWorkspaceId: string | undefined;
	reason: "same_tab" | "zoomed_tab" | undefined;
}

export interface MovePaneParams {
	paneId: string;
	destination: PaneMoveDestination;
}

export async function movePane(transport: Transport, params: MovePaneParams): Promise<PaneMoveResult> {
	const result: unknown = await transport.request("pane.move", { pane_id: params.paneId, destination: params.destination, focus: false });
	const r = payload(result, "pane_move", "move_result", "pane.move");
	const pane = r.pane;
	if (!isRecord(pane) || typeof r.changed !== "boolean") malformed("pane.move", "pane_move.move_result.pane + changed", result);
	return {
		changed: r.changed,
		pane: pane as unknown as PaneInfo,
		previousPaneId: optionalString(r, "previous_pane_id"),
		previousTabId: optionalString(r, "previous_tab_id"),
		createdTab: (isRecord(r.created_tab) ? r.created_tab : undefined) as TabInfo | undefined,
		createdWorkspace: (isRecord(r.created_workspace) ? r.created_workspace : undefined) as WorkspaceInfo | undefined,
		closedTabId: optionalString(r, "closed_tab_id"),
		closedWorkspaceId: optionalString(r, "closed_workspace_id"),
		reason: r.reason === "same_tab" || r.reason === "zoomed_tab" ? r.reason : undefined,
	};
}

/** The `result` of a layout reply, checked on its `type`, then the one record it carries (`move_result`, `zoom`, …). */
function payload(result: unknown, type: string, key: string, method: string): Record<string, unknown> {
	if (!isRecord(result) || result.type !== type || !isRecord(result[key])) malformed(method, `${type}.${key}`, result);
	return result[key] as Record<string, unknown>;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	return typeof record[key] === "string" ? (record[key] as string) : undefined;
}

function malformed(method: string, expected: string, result: unknown): never {
	throw HerdrToolsError.validation(`herdr ${method}`, `respuesta malformada (esperado ${expected}): ${peek(result)}`);
}

export interface PaneSwapResult {
	changed: boolean;
	sourcePaneId: string;
	targetPaneId: string | undefined;
	/** Why nothing moved: `no_neighbor` | `same_pane` | `not_found` | `cross_tab` (a result, not an error). */
	reason: string | undefined;
}

export interface PaneResizeResult {
	changed: boolean;
	paneId: string;
	reason: "unchanged" | undefined;
}

export interface PaneZoomResult {
	changed: boolean;
	zoomed: boolean;
	paneId: string;
	/** herdr focuses the pane it zooms (verified live): the tool did not ask for it, but it happens. */
	focusChanged: boolean;
	/** Why nothing changed: `single_pane` | `already_zoomed` | `already_unzoomed`. */
	reason: string | undefined;
}

/** Either `pane_id` + `direction` (the neighbour that way) or the explicit pair `source_pane_id` + `target_pane_id`. */
export interface SwapPaneParams {
	paneId?: string;
	direction?: "left" | "right" | "up" | "down";
	sourcePaneId?: string;
	targetPaneId?: string;
}

export async function swapPane(transport: Transport, params: SwapPaneParams): Promise<PaneSwapResult> {
	const result: unknown = await transport.request("pane.swap", {
		pane_id: params.paneId,
		direction: params.direction,
		source_pane_id: params.sourcePaneId,
		target_pane_id: params.targetPaneId,
	});
	const r = payload(result, "pane_swap", "swap", "pane.swap");
	if (typeof r.changed !== "boolean" || typeof r.source_pane_id !== "string") malformed("pane.swap", "pane_swap.swap.changed + source_pane_id", result);
	return { changed: r.changed, sourcePaneId: r.source_pane_id, targetPaneId: optionalString(r, "target_pane_id"), reason: optionalString(r, "reason") };
}

export async function resizePane(transport: Transport, params: { paneId: string; direction: string; amount?: number }): Promise<PaneResizeResult> {
	const result: unknown = await transport.request("pane.resize", { pane_id: params.paneId, direction: params.direction, amount: params.amount });
	const r = payload(result, "pane_resize", "resize", "pane.resize");
	if (typeof r.changed !== "boolean" || typeof r.pane_id !== "string") malformed("pane.resize", "pane_resize.resize.changed + pane_id", result);
	return { changed: r.changed, paneId: r.pane_id, reason: r.reason === "unchanged" ? r.reason : undefined };
}

export async function zoomPane(transport: Transport, params: { paneId: string; mode: "on" | "off" | "toggle" }): Promise<PaneZoomResult> {
	const result: unknown = await transport.request("pane.zoom", { pane_id: params.paneId, mode: params.mode });
	const r = payload(result, "pane_zoom", "zoom", "pane.zoom");
	if (typeof r.changed !== "boolean" || typeof r.zoomed !== "boolean" || typeof r.pane_id !== "string") malformed("pane.zoom", "pane_zoom.zoom.changed + zoomed + pane_id", result);
	return {
		changed: r.changed,
		zoomed: r.zoomed,
		paneId: r.pane_id,
		focusChanged: r.focus_changed === true,
		reason: optionalString(r, "reason"),
	};
}

/** What a rename / focus answers: the target as it is now (herdr 0.9.5: `pane_info.pane`, `tab_info.tab`, `workspace_info.workspace`). */
export interface LabeledTarget {
	kind: TargetKind;
	id: string;
	label: string | undefined;
}

/** The three things rename and focus work on; each maps to its own herdr method and answer shape below. */
export type TargetKind = "pane" | "tab" | "workspace";

const RENAME_METHOD = { pane: "pane.rename", tab: "tab.rename", workspace: "workspace.rename" } as const;
const FOCUS_METHOD = { pane: "pane.focus", tab: "tab.focus", workspace: "workspace.focus" } as const;
const RESULT_KEY = { pane: "pane_info", tab: "tab_info", workspace: "workspace_info" } as const;
const PAYLOAD_KEY = { pane: "pane", tab: "tab", workspace: "workspace" } as const;

export interface RenameTargetParams {
	kind: TargetKind;
	id: string;
	label: string;
}

export async function renameTarget(transport: Transport, params: RenameTargetParams): Promise<LabeledTarget> {
	const method = RENAME_METHOD[params.kind];
	const result: unknown = await transport.request(method, targetParams(params.kind, params.id, params.label));
	const r = payload(result, RESULT_KEY[params.kind], PAYLOAD_KEY[params.kind], method);
	return labeledTarget(params.kind, r, method, result);
}

export async function focusTarget(transport: Transport, kind: TargetKind, id: string): Promise<LabeledTarget> {
	const method = FOCUS_METHOD[kind];
	const result: unknown = await transport.request(method, targetParams(kind, id));
	const r = payload(result, RESULT_KEY[kind], PAYLOAD_KEY[kind], method);
	return labeledTarget(kind, r, method, result);
}

function targetParams(kind: TargetKind, id: string, label?: string): Record<string, unknown> {
	const params: Record<string, unknown> = { pane: { pane_id: id }, tab: { tab_id: id }, workspace: { workspace_id: id } }[kind];
	if (label !== undefined) params.label = label;
	return params;
}

function labeledTarget(kind: TargetKind, record: Record<string, unknown>, method: string, result: unknown): LabeledTarget {
	const id = record[ID_KEY[kind]];
	if (typeof id !== "string") malformed(method, `${RESULT_KEY[kind]}.${PAYLOAD_KEY[kind]}.${ID_KEY[kind]}`, result);
	return { kind, id, label: optionalString(record, "label") };
}

const ID_KEY = { pane: "pane_id", tab: "tab_id", workspace: "workspace_id" } as const;
