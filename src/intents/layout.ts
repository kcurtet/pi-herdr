/**
 * herdr_layout (#57, spec D10): the seven organizing actions over the ids `herdr_status` prints, one herdr
 * command per action. Targets come from the same snapshot (an agent name wherever a pane is expected); a
 * wrong-kind id gets the server's reason plus the ids of the expected kind. Nothing here closes, restarts or
 * interrupts anything: what herdr closes on its own (a tab emptied by a move) is reported, never asked for.
 *
 * NUT-150: the session's openings follow two of the actions. A `split` of a pane inside an opened workspace /
 * tab of this session records the new pane with that opening (`herdr_close` closes it alone, without `force`);
 * a split anywhere else records nothing — a launched agent's workspace is the launch record's, as today. A
 * `move` of a recorded pane that herdr renumbers updates the record; a reply without the new id leaves it as it
 * was and the line says so — nothing is guessed. NUT-214: a launched agent's record follows a `move` of its pane the
 * same way, from the reply, so an idle one (no watcher) stays closable by name.
 *
 * NUT-194 (spec NUT-61): before anything is sent, every pane the call names as `pane` or `targetPane` — in the seven
 * actions alike, `split` included (a split adds a pane beside the target) — is asked the admission question of
 * src/session/admission.ts: this session launched or opened it, or it is seated in this session's cwd; nobody else,
 * and no `force`. A destination `tab` or `workspace` is never asked: nobody owns a tab or a workspace (shared
 * workspaces and builder+reviewer tabs are the norm), so the caller's own pane moves into another workspace's tab as
 * today. A target the tree does not have is «does not exist», as before — nothing is asked here.
 */
import type { HerdrClient } from "../client/herdr.ts";
import type { PaneMoveDestination, PaneMoveResult, PaneZoomResult, TabMoveDestination, TargetKind } from "../client/layout.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import { looksLikePaneId, type SessionSnapshot } from "../herdr-types.ts";
import { admitOrThrow, reachTargetOf, type ReachEnv } from "../session/admission.ts";
import type { OwnedRecord, OwnedRegistry } from "../session/owned.ts";
import type { LaunchRegistry } from "../session/launches.ts";

export const LAYOUT_ACTIONS = ["move", "swap", "resize", "zoom", "split", "rename", "focus"] as const;
export type LayoutAction = (typeof LAYOUT_ACTIONS)[number];

/** Directions as the CLI takes them: splits and tab moves go right|down; swaps and resizes go any way. */
export const SPLIT_DIRECTIONS = ["right", "down"] as const;
export const ANY_DIRECTIONS = ["left", "right", "up", "down"] as const;
export const ZOOM_MODES = ["on", "off", "toggle"] as const;

type AnyDirection = (typeof ANY_DIRECTIONS)[number];

export interface LayoutArgs {
	action: string;
	/** Pane id, or an agent name wherever a pane is expected. */
	pane?: string;
	/** Destination tab (`move`), or the tab of `rename` / `focus`. */
	tab?: string;
	/** Workspace of the new tab (`move`), or the workspace of `rename` / `focus`. */
	workspace?: string;
	/** `move`: into a new tab (of `workspace`, else of the pane's workspace). */
	newTab?: boolean;
	/** `move`: beside this pane of the destination tab; `swap`: the other pane of an explicit pair. */
	targetPane?: string;
	direction?: string;
	/** `move` / `split`: size of the new pane, 0..1. */
	ratio?: number;
	/** `resize`: how much (herdr's default when omitted). */
	amount?: number;
	/** `zoom`: on|off|toggle (default toggle). */
	mode?: string;
	/** `rename`: the new label; `move` + `newTab`: the new tab's label. */
	label?: string;
	/** `split`: cwd of the new pane (default: the split pane's). */
	cwd?: string;
}

export interface LayoutResult {
	action: LayoutAction;
	/** The one-line answer. */
	text: string;
}

/** What every action needs: the client to send its one command with, and the snapshot read on demand (agent names, valid ids). */
export interface LayoutContext {
	client: HerdrClient;
	snapshotOf: () => Promise<SessionSnapshot>;
	/** NUT-194: the caller the admission answers for, and its sources. */
	env: ReachEnv;
	/** NUT-150: absent (a test, a caller without a session) → nothing is recorded and nothing is followed. */
	owned?: OwnedRegistry;
	/** NUT-214: the session's launches — a `move` of a launched agent's pane updates its record from the reply. */
	launches?: Pick<LaunchRegistry, "find" | "markMoved">;
}

/** NUT-194: the admission's `ReachEnv` — this pi's environment, its cwd, the cache root of the session files and its run panes (memory only). */
export interface LayoutDeps extends ReachEnv {
	/** NUT-150: the session's openings — a `split` inside one records the new pane, a `move` of a recorded pane updates it. */
	owned?: OwnedRegistry;
	/** NUT-214: the session's launches — a `move` of a launched agent updates its record. */
	launches?: Pick<LaunchRegistry, "find" | "markMoved">;
}

export async function layout(client: HerdrClient, args: LayoutArgs, deps: LayoutDeps): Promise<LayoutResult> {
	await client.ensureAvailable();
	const action = parseAction(args.action);
	const ctx: LayoutContext = { client, snapshotOf: lazySnapshot(client), env: deps, owned: deps.owned, launches: deps.launches };
	try {
		return { action, text: await run(action, ctx, args) };
	} catch (err) {
		throw await withValidIds(err, ctx.snapshotOf, args);
	}
}

async function run(action: LayoutAction, ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	switch (action) {
		case "move":
			return move(ctx, args);
		case "swap":
			return swap(ctx, args);
		case "resize":
			return resize(ctx, args);
		case "zoom":
			return zoom(ctx, args);
		case "split":
			return split(ctx, args);
		case "rename":
			return rename(ctx, args);
		case "focus":
			return focus(ctx, args);
	}
}

function parseAction(value: string | undefined): LayoutAction {
	if (value && (LAYOUT_ACTIONS as readonly string[]).includes(value)) return value as LayoutAction;
	throw HerdrToolsError.validation("herdr_layout action", `unknown: ${value ?? "(absent)"}; valid: ${LAYOUT_ACTIONS.join(", ")}`);
}

function lazySnapshot(client: HerdrClient): () => Promise<SessionSnapshot> {
	let snapshot: SessionSnapshot | undefined;
	return async () => (snapshot ??= await client.snapshot());
}

// ---- targets ----

/**
 * A pane the call names — `pane` or `targetPane`: its id, or the pane of the agent with that name (herdr_status's
 * snapshot) — admitted for this caller (NUT-194) before it is sent anywhere. `what` names the argument in the refusal.
 */
async function paneTarget(target: string | undefined, action: LayoutAction, ctx: LayoutContext, what: string): Promise<string> {
	if (!target) throw HerdrToolsError.validation(`herdr_layout ${action}`, "the pane is missing (pane id or agent name)");
	const snapshot = await ctx.snapshotOf();
	const paneId = looksLikePaneId(target) ? target : (snapshot.agents.find((a) => a.name === target)?.pane_id ?? target);
	// What the tree does not have is «does not exist», as before (the server's reason, then the valid ids): nothing is asked here.
	const reached = reachTargetOf(snapshot, paneId);
	if (reached) admitOrThrow(ctx.env, reached, snapshot, `herdr_layout ${action} ${what} "${target}"`);
	return paneId;
}

/** Exactly one of pane | tab | workspace (rename, focus). */
async function singleTarget(args: LayoutArgs, action: LayoutAction, ctx: LayoutContext): Promise<{ kind: TargetKind; id: string }> {
	const given = (["pane", "tab", "workspace"] as const).filter((kind) => args[kind] !== undefined);
	if (given.length === 0) throw HerdrToolsError.validation(`herdr_layout ${action}`, "the target is missing: pane, tab or workspace (one)");
	if (given.length > 1) throw HerdrToolsError.validation(`herdr_layout ${action}`, `${given.slice(0, 2).join(" and ")} at once: one single target`);
	const kind = given[0];
	return { kind, id: kind === "pane" ? await paneTarget(args.pane, action, ctx, "pane") : (args[kind] as string) };
}

/** A value that may be omitted (then the caller's default applies); any other value must be one of `allowed`. */
function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], action: LayoutAction, what: string): T | undefined {
	const found = allowed.find((candidate) => candidate === value);
	if (value !== undefined && found === undefined) throw invalid(action, what, value, allowed);
	return found;
}

/** A value that must be given and be one of `allowed`. */
function requiredOneOf<T extends string>(value: string | undefined, allowed: readonly T[], action: LayoutAction, what: string): T {
	if (value === undefined || value === "") throw HerdrToolsError.validation(`herdr_layout ${action}`, `${what} is missing (${allowed.join("|")})`);
	return oneOf(value, allowed, action, what) ?? invalid(action, what, value, allowed);
}

/** The refusal of a value outside `allowed`; returns `never`, so a `??` on it needs no cast. */
function invalid(action: LayoutAction, what: string, value: string | undefined, allowed: readonly string[]): never {
	throw HerdrToolsError.validation(`herdr_layout ${action}`, `${what} "${value}" is not valid (${allowed.join("|")})`);
}

/** `swap` and `resize`: the direction must be given. */
function requiredDirection(value: string | undefined, allowed: readonly AnyDirection[], action: LayoutAction): AnyDirection {
	return requiredOneOf(value, allowed, action, "direction");
}

function ratio(value: number | undefined, action: LayoutAction): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value >= 1) throw HerdrToolsError.validation(`herdr_layout ${action}`, `ratio ${value} outside (0, 1)`);
	return value;
}

const SIDE = { right: "to the right of", down: "below" } as const;

// ---- move ----

async function move(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	// The two forms of a move are exclusive: a parameter of the other one is a slip, refused by name before anything is sent.
	const given = (names: Record<string, unknown>) => Object.keys(names).filter((name) => names[name] !== undefined);
	if (args.newTab) refuseBesides("newTab", given({ tab: args.tab, targetPane: args.targetPane, direction: args.direction, ratio: args.ratio }));
	else refuseBesides("tab", given({ workspace: args.workspace, label: args.label }));
	// The arguments are validated before any pane is resolved: a slip is told as such, whoever the caller is.
	const way = args.newTab ? undefined : oneOf(args.direction, SPLIT_DIRECTIONS, "move", "direction");
	const size = ratio(args.ratio, "move");
	if (!args.newTab && !args.tab) throw HerdrToolsError.validation("herdr_layout move", "the destination is missing: tab (tab id) or newTab: true");
	const paneId = await paneTarget(args.pane, "move", ctx, "pane");
	const destination = args.newTab ? newTabDestination(args) : await tabDestination(args, ctx, { split: way ?? "right", ratio: size });
	const result = await ctx.client.movePane({ paneId, destination });
	// NUT-150: a recorded pane that herdr renumbered is recorded under its new id; a reply without it keeps the old one, said here.
	const followed = ctx.owned?.recordMove(paneId, { changed: result.changed, paneId: paneIdOf(result) });
	// NUT-214: a launched agent's record follows the move at once, from the reply — an idle agent has no watcher to tell MOVED later.
	ctx.launches && followLaunched(ctx.launches, paneId, result);
	const kept = followed?.kind === "kept" ? `this session's record kept under its former id (${followed.oldPaneId}): the answer did not carry the pane's new id` : undefined;
	return movedLine(result, destination, kept);
}

/** The pane id the move answers with, when it carries one: the cast in the client hides a missing one. */
function paneIdOf(result: PaneMoveResult): string | undefined {
	const id = result.pane?.pane_id;
	return typeof id === "string" && id !== "" ? id : undefined;
}

/** NUT-214: the record of the launched agent whose pane `oldPaneId` was, when the reply names the pane as it is now (its tab and workspace too) — followed through `markMoved`, the watcher's own. Nothing guessed from a reply that says less. */
function followLaunched(launches: NonNullable<LayoutContext["launches"]>, oldPaneId: string, result: PaneMoveResult): void {
	const now = paneIdOf(result);
	const { tab_id: tabId, workspace_id: workspaceId } = result.pane ?? {};
	if (!result.changed || now === undefined || tabId === undefined || workspaceId === undefined) return;
	const rec = launches.find(oldPaneId);
	if (rec) launches.markMoved(rec, { paneId: now, tabId, workspaceId });
}

/** `--tab <id> --split <right|down>`: herdr 0.9.5 always splits inside the destination tab (right unless told otherwise); `anchor` carries the already validated split and ratio. */
async function tabDestination(args: LayoutArgs, ctx: LayoutContext, anchor: { split: "right" | "down"; ratio: number | undefined }): Promise<TabMoveDestination> {
	const destination: TabMoveDestination = { type: "tab", tab_id: args.tab as string, split: anchor.split };
	// `targetPane` is a pane like any other (D10): an id, or the pane of the agent with that name.
	if (args.targetPane !== undefined) destination.target_pane_id = await paneTarget(args.targetPane, "move", ctx, "targetPane");
	if (anchor.ratio !== undefined) destination.ratio = anchor.ratio;
	return destination;
}

/** `with newTab neither tab, targetPane, direction nor ratio is valid`: the parameters of the other form of a move, named. */
function refuseBesides(form: "newTab" | "tab", names: string[]): void {
	if (names.length === 0) return;
	const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} nor ${names[names.length - 1]}`;
	throw HerdrToolsError.validation("herdr_layout move", `with ${form} ${names.length === 1 ? "" : "neither "}${listed} is not valid`);
}

function newTabDestination(args: LayoutArgs): PaneMoveDestination {
	const destination: PaneMoveDestination = { type: "new_tab" };
	if (args.workspace) destination.workspace_id = args.workspace;
	if (args.label) destination.label = args.label;
	return destination;
}

function movedLine(result: PaneMoveResult, destination: PaneMoveDestination, note?: string): string {
	const { pane } = result;
	const now = paneIdOf(result) ?? "?";
	if (!result.changed) return `pane ${now} not moved (${result.reason ?? "no change"})`;
	// A reply that carried no tab id says so, like a swap without its counterpart.
	const tabId = pane.tab_id || "?";
	const where = destination.type === "new_tab"
		? `new tab ${tabId}${quoted(result.createdTab?.label)} (workspace ${pane.workspace_id ?? "?"})`
		: `tab ${tabId}${beside(destination)}`;
	const before = result.previousPaneId && result.previousPaneId !== now ? ` (before ${result.previousPaneId})` : "";
	const parts = [`pane ${now} moved to ${where}${before}`];
	if (result.closedTabId) parts.push(closed("tab", result.closedTabId));
	if (result.closedWorkspaceId) parts.push(closed("workspace", result.closedWorkspaceId));
	if (note) parts.push(note);
	return parts.join(" · ");
}

/** The anchored split of a tab move: ` below w1:p1 (0.3)`; empty for the plain form. Says what was sent, ids included. */
function beside(destination: TabMoveDestination): string {
	const anchor = destination.target_pane_id ? ` ${SIDE[destination.split]} ${destination.target_pane_id}` : "";
	return `${anchor}${destination.ratio !== undefined ? ` (${destination.ratio})` : ""}`;
}

function quoted(label: string | undefined): string {
	return label ? ` "${label}"` : "";
}

function closed(kind: "tab" | "workspace", id: string): string {
	return `${kind} ${id} closed (it was left empty)`;
}

// ---- swap, resize ----

async function swap(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	const hasDirection = args.direction !== undefined;
	const hasTarget = args.targetPane !== undefined;
	if (!hasDirection && !hasTarget) throw HerdrToolsError.validation("herdr_layout swap", "direction (left|right|up|down) or targetPane is missing");
	if (hasDirection && hasTarget) throw HerdrToolsError.validation("herdr_layout swap", "direction and targetPane at once: one of the two");
	const result = hasTarget
		? await ctx.client.swapPane({ sourcePaneId: await paneTarget(args.pane, "swap", ctx, "pane"), targetPaneId: await paneTarget(args.targetPane, "swap", ctx, "targetPane") })
		: await ctx.client.swapPane({ paneId: await paneTarget(args.pane, "swap", ctx, "pane"), direction: requiredDirection(args.direction, ANY_DIRECTIONS, "swap") });
	if (!result.changed) return `pane ${result.sourcePaneId} not swapped (${result.reason ?? "no change"})`;
	return `pane ${result.sourcePaneId} swapped with ${result.targetPaneId ?? result.reason ?? "?"}`;
}

async function resize(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	const way = requiredDirection(args.direction, ANY_DIRECTIONS, "resize");
	const paneId = await paneTarget(args.pane, "resize", ctx, "pane");
	const result = await ctx.client.resizePane({ paneId, direction: way, amount: args.amount });
	if (!result.changed) return `pane ${result.paneId} unchanged (${result.reason ?? "no change"})`;
	return `pane ${result.paneId} resized ${way}${args.amount !== undefined ? ` (${args.amount})` : ""}`;
}

// ---- zoom ----

async function zoom(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	const mode = oneOf(args.mode, ZOOM_MODES, "zoom", "mode") ?? "toggle";
	const paneId = await paneTarget(args.pane, "zoom", ctx, "pane");
	return zoomLine(await ctx.client.zoomPane({ paneId, mode }));
}

function zoomLine(result: PaneZoomResult): string {
	const where = `pane ${result.paneId}`;
	if (!result.changed) return `${where} was already ${result.zoomed ? "with" : "without"} zoom (${result.reason ?? "no change"})`;
	return `${where} zoom ${result.zoomed ? "on" : "off"}${result.focusChanged ? " · focus on the pane" : ""}`;
}

// ---- split ----

async function split(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	const way = oneOf(args.direction, SPLIT_DIRECTIONS, "split", "direction") ?? "right";
	const size = ratio(args.ratio, "split");
	const origin = await paneTarget(args.pane, "split", ctx, "pane");
	// NUT-150: which opening, if any, holds the pane being split — asked of the snapshot only when this session has one.
	const opening = ctx.owned?.hasOpenings() ? await openingOf(ctx, origin) : undefined;
	const created = await ctx.client.splitPane({ targetPaneId: origin, direction: way, ratio: size, cwd: args.cwd });
	if (opening) ctx.owned?.addPane(opening, { paneId: created.paneId, origin: "split" });
	return `pane ${created.paneId} created ${SIDE[way]} ${origin}${size !== undefined ? ` (${size})` : ""} in tab ${created.tabId}, without focus`;
}

/** NUT-150: the live workspace / tab opening of this session that holds `paneId` (by id, or by the agent named after it). */
async function openingOf(ctx: LayoutContext, paneId: string): Promise<OwnedRecord | undefined> {
	const pane = (await ctx.snapshotOf()).panes.find((p) => p.pane_id === paneId);
	return pane && ctx.owned ? ctx.owned.openingContaining(pane) : undefined;
}

// ---- rename, focus ----

async function rename(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	if (!args.label) throw HerdrToolsError.validation("herdr_layout rename", "label is missing");
	const { kind, id } = await singleTarget(args, "rename", ctx);
	const target = await ctx.client.renameTarget({ kind, id, label: args.label });
	return `${kind} ${target.id} renamed${quoted(target.label)}`;
}

async function focus(ctx: LayoutContext, args: LayoutArgs): Promise<string> {
	const { kind, id } = await singleTarget(args, "focus", ctx);
	const target = await ctx.client.focusTarget(kind, id);
	return `focus on ${kind} ${target.id}`;
}

// ---- errors: the server's reason plus the ids of the kind it did not find ----

/** herdr 0.9.5 answers a missing anchor of a tab move with its own code: `target_pane_not_found`, naming the target. */
const TARGET_PANE_NOT_FOUND = "target_pane_not_found";

const NOT_FOUND: Record<string, TargetKind> = { pane_not_found: "pane", target_pane_not_found: "pane", tab_not_found: "tab", workspace_not_found: "workspace" };

/**
 * A `*_not_found` from herdr gets the valid ids of the expected kind appended. The snapshot is best effort on
 * purpose: when it fails, the server's own reason comes back bare rather than being masked by a secondary
 * failure (the human still learns which id herdr rejected; the list is a courtesy, not the diagnosis).
 */
async function withValidIds(err: unknown, snapshotOf: () => Promise<SessionSnapshot>, args: LayoutArgs): Promise<unknown> {
	if (!(err instanceof HerdrMethodError)) return err;
	const kind = NOT_FOUND[err.code];
	if (!kind) return err;
	try {
		const snapshot = await snapshotOf();
		// herdr 0.9.5's `source pane not found` names no id: the line prefixes the one that was sent — the target's when
		// the target is the pane it did not find, the source's (or the tab's, the workspace's) in every other case.
		const ofTarget = err.code === TARGET_PANE_NOT_FOUND && args.targetPane !== undefined;
		const given = ofTarget ? args.targetPane : { pane: args.pane, tab: args.tab, workspace: args.workspace }[kind];
		// Every action validates its target before sending, so one is always there; were none, the server's reason comes back as it is.
		if (given === undefined) return err;
		return HerdrToolsError.validation("herdr_layout", `${err.method}: ${err.code} — ${kind} ${sentId(kind, given, snapshot)}: ${err.herdrMessage}; ${describeKind(snapshot, kind)}`);
	} catch {
		return err;
	}
}

/** The id this call sent for `kind`: an id as given, or the pane a name resolved to (that snapshot is the one already taken). */
function sentId(kind: TargetKind, given: string, snapshot: SessionSnapshot): string {
	if (kind !== "pane" || looksLikePaneId(given)) return given;
	return snapshot.agents.find((a) => a.name === given)?.pane_id ?? given;
}

/** The ids of one kind as `herdr_status` names them, with their label: `w1:t1 "1", w2:t1 "nyx"`. */
function describeKind(snapshot: SessionSnapshot, kind: TargetKind): string {
	const withLabel = (id: string, label: string | undefined) => (label ? `${id} "${label}"` : id);
	if (kind === "pane") {
		const agents = snapshot.agents.map((a) => `${a.name ?? a.pane_id} (${a.pane_id})`).join(", ");
		return `valid panes: ${snapshot.panes.map((p) => p.pane_id).join(", ")}; agents: ${agents}`;
	}
	if (kind === "tab") return `valid tabs: ${snapshot.tabs.map((t) => withLabel(t.tab_id, t.label)).join(", ")}`;
	return `valid workspaces: ${snapshot.workspaces.map((w) => withLabel(w.workspace_id, w.label)).join(", ")}`;
}
