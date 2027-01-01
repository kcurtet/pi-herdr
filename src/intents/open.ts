/**
 * `herdr_open` (#37, spec §4): an empty workspace, tab or pane, never stealing the
 * focus. Everything is validated before anything is created; what gets created is
 * registered as an "opening" of this session (`OwnedRegistry`), so `herdr_close`
 * can close it without `force`.
 *
 *   tab        → `tab.create` in THIS session's workspace (`HERDR_WORKSPACE_ID`)
 *   pane       → `pane.split` of THIS session's pane (`HERDR_PANE_ID`), `direction` right|down
 *   workspace  → `workspace.create`
 */
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { HerdrClient } from "../client/herdr.ts";
import { refuseSecondWorkspace } from "./worktree.ts";
import { closeTopology, targetAlreadyGone, type CreatedTopology, MalformedCreateError } from "../client/topology.ts";
import type { Topology } from "../herdr-types.ts";
import { HerdrToolsError, withoutPrefix } from "../errors.ts";
import { OwnedRegistry } from "../session/owned.ts";

export const OPEN_TOPOLOGIES = ["tab", "pane", "workspace"] as const satisfies readonly Topology[];
export const SPLIT_DIRECTIONS = ["right", "down"] as const;

export interface OpenArgs {
	cwd?: string;
	label?: string;
	topology?: string;
	direction?: string;
}

export interface OpenDeps {
	/** This pi's environment: `HERDR_PANE_ID` / `HERDR_WORKSPACE_ID` anchor what gets created. */
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd: default `cwd`. */
	cwd: string;
	owned: OwnedRegistry;
	/** Directory check of `cwd` (herdr silently falls back to $HOME on a cwd that does not exist — verified live). */
	exists?: (path: string) => boolean;
}

export interface OpenResult {
	topology: Topology;
	workspaceId: string;
	tabId: string;
	paneId: string;
	/** `label ?? basename(cwd)`; empty for a pane (panes take no label). */
	label: string;
	text: string;
}

export function planOpen(args: OpenArgs, deps: OpenDeps): { topology: Topology; cwd: string; label: string; direction: "right" | "down" } {
	const raw = (args.topology ?? "tab").trim();
	const topology = OPEN_TOPOLOGIES.find((t) => t === raw);
	if (!topology) throw HerdrToolsError.validation("herdr_open topology", `must be one of ${OPEN_TOPOLOGIES.join("|")} (received ${String(args.topology)})`);
	const cwd = (args.cwd ?? deps.cwd).trim() || deps.cwd;
	if (!(deps.exists ?? isDirectory)(cwd)) throw HerdrToolsError.validation("herdr_open cwd", `does not exist or is not a directory: ${cwd}`);
	const rawDirection = (args.direction ?? "").trim();
	const direction = SPLIT_DIRECTIONS.find((d) => d === rawDirection);
	if (rawDirection && !direction) throw HerdrToolsError.validation("herdr_open direction", `must be one of ${SPLIT_DIRECTIONS.join("|")} (received ${String(args.direction)})`);
	if (direction && topology !== "pane") throw HerdrToolsError.validation("herdr_open direction", `only with topology pane (received topology ${topology})`);
	if (topology === "tab" && !deps.env.HERDR_WORKSPACE_ID) {
		throw HerdrToolsError.validation("herdr_open topology tab", "HERDR_WORKSPACE_ID absent — the tab cannot be anchored to this session's workspace");
	}
	if (topology === "pane" && !deps.env.HERDR_PANE_ID) {
		throw HerdrToolsError.validation("herdr_open topology pane", "HERDR_PANE_ID absent — the pane to split is unknown");
	}
	const label = topology === "pane" ? "" : ((args.label ?? "").trim() || basename(cwd));
	return { topology, cwd, label, direction: direction ?? "right" };
}

export async function openPanel(client: HerdrClient, args: OpenArgs, deps: OpenDeps): Promise<OpenResult> {
	const plan = planOpen(args, deps);
	// Spec §4: every tool fails with `no herdr` outside herdr, even when its answer would not need herdr.
	await client.ensureAvailable();
	// NUT-235: a folder holds one workspace — the second one on it is refused before anything is created.
	if (plan.topology === "workspace") refuseSecondWorkspace(await client.snapshot(), plan.cwd);
	let ids: CreatedTopology;
	try {
		ids =
			plan.topology === "pane"
				? await client.splitPane({ cwd: plan.cwd, targetPaneId: deps.env.HERDR_PANE_ID ?? "", direction: plan.direction })
				: plan.topology === "workspace"
					? await client.createWorkspace({ cwd: plan.cwd, label: plan.label })
					: await client.createTab({ cwd: plan.cwd, label: plan.label, workspaceId: deps.env.HERDR_WORKSPACE_ID ?? "" });
	} catch (err) {
		// NUT-182: the creation ran on herdr's side but answered what cannot be parsed — what it made is undone or named, never left behind unregistered.
		if (err instanceof MalformedCreateError) throw await undoMalformedOpen({ client, plan, env: deps.env, owned: deps.owned, cause: err });
		throw err;
	}
	deps.owned.add({
		kind: "opening",
		topology: plan.topology,
		targetId: plan.topology === "tab" ? ids.tabId : plan.topology === "pane" ? ids.paneId : ids.workspaceId,
		paneId: ids.paneId,
		tabId: ids.tabId,
		workspaceId: ids.workspaceId,
		label: plan.label,
		cwd: plan.cwd,
		createdAt: Date.now(),
		// NUT-150: the pane a tab / workspace opening leaves is this session's too — closable alone by its pane id (a pane opening is its own record).
		...(plan.topology === "pane" ? {} : { panes: [{ paneId: ids.paneId, origin: "open" as const }] }),
	});
	return { topology: plan.topology, ...ids, label: plan.label, text: renderOpen(plan.topology, ids, plan, deps.env) };
}

/** `herdr_open (<what>, <where it went>)`: the tab's workspace, the pane's split target, the workspace's cwd. */
function whereOpen(plan: { topology: Topology; cwd: string }, env: Record<string, string | undefined>): string {
	if (plan.topology === "tab") return `workspace ${env.HERDR_WORKSPACE_ID ?? "?"}`;
	if (plan.topology === "pane") return `a split of ${env.HERDR_PANE_ID ?? "?"}`;
	return `cwd ${plan.cwd}`;
}

function openTargetId(topology: Topology, ids: Partial<CreatedTopology>): string {
	return topology === "tab" ? ids.tabId ?? "" : topology === "pane" ? ids.paneId ?? "" : ids.workspaceId ?? "";
}

/**
 * NUT-182: the creation ran on herdr's side but its answer cannot be parsed. With the id of what was asked for (the
 * tab, the pane, the workspace) it is recorded like any opening and closed at once; without it nothing is closed by a
 * guess and nothing is recorded — a human closes it. Either way the error says what herdr answered and what became of it.
 */
async function undoMalformedOpen(ctx: { client: HerdrClient; plan: { topology: Topology; cwd: string; label: string }; env: Record<string, string | undefined>; owned: OwnedRegistry; cause: MalformedCreateError }): Promise<HerdrToolsError> {
	const { client, plan, env, owned, cause } = ctx;
	const partial = (key: keyof CreatedTopology): string => cause.ids[key] ?? "";
	const ids = { paneId: partial("paneId"), tabId: partial("tabId"), workspaceId: partial("workspaceId") };
	const targetId = openTargetId(plan.topology, ids);
	const what = `${plan.topology}${plan.topology === "pane" ? "" : ` ${targetId} "${plan.label}"`}`;
	const head = `herdr_open (${what}, ${whereOpen(plan, env)})`;
	const why = withoutPrefix(cause);
	if (targetId === "") {
		throw HerdrToolsError.validation(head, `${why}; can't close it: the answer carried no ${plan.topology}_id, so it may still be in herdr — close it by hand: herdr_status + herdr_close with force:true`);
	}
	const record = owned.add({
		kind: "opening",
		topology: plan.topology,
		targetId,
		paneId: ids.paneId,
		tabId: ids.tabId,
		workspaceId: ids.workspaceId,
		label: plan.label,
		cwd: plan.cwd,
		createdAt: Date.now(),
		// NUT-150, as after a parsed creation: the pane a tab / workspace opening left is this session's too (a pane opening is its own record).
		...(plan.topology === "pane" || ids.paneId === "" ? {} : { panes: [{ paneId: ids.paneId, origin: "open" as const }] }),
	});
	try {
		await closeTopology(client, { topology: plan.topology, targetId });
	} catch (err) {
		if (!targetAlreadyGone(err)) throw HerdrToolsError.validation(head, `${why}; ${what} ALSO failed to close: ${withoutPrefix(err)} — it is still this session's; close it with herdr_close`);
		owned.markClosed(record);
		throw HerdrToolsError.validation(head, `${why}; ${what} was already closed`);
	}
	owned.markClosed(record);
	throw HerdrToolsError.validation(head, `${why}; ${what} closed`);
}

function renderOpen(topology: Topology, ids: { workspaceId: string; tabId: string; paneId: string }, plan: { cwd: string; direction: "right" | "down"; label: string }, env: Record<string, string | undefined>): string {
	const where =
		topology === "tab"
			? `tab ${ids.tabId} "${plan.label}" (pane ${ids.paneId}, workspace ${ids.workspaceId})`
			: topology === "pane"
				? `pane ${ids.paneId} (split ${plan.direction} of ${env.HERDR_PANE_ID}, tab ${ids.tabId})`
				: `workspace ${ids.workspaceId} "${plan.label}" (tab ${ids.tabId}, pane ${ids.paneId})`;
	return `Opened ${where}, without focus, cwd ${plan.cwd}. It is empty (no agent): run in it with herdr_run({pane:"${ids.paneId}"}) or send keys with herdr_keys. Close it with herdr_close.`;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return existsSync(path);
	}
}

