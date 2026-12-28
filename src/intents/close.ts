/**
 * `herdr_close` — close what this session created (spec §4, #37): a dispatch (its
 * topology is closed through the lifecycle and the record marked closed, #34), an
 * opening of `herdr_open` or a kept run pane of `herdr_run` (the `OwnedRegistry`),
 * each by name / id / label and without `force`. Anything else — a workspace, tab
 * or pane opened by hand, by another pi, another session's dispatch — is refused
 * unless `force:true`, and the refusal says what lives in there (agents, or a
 * bare shell). Idempotent, one line per target, never throws for one target's
 * failure (the line says what happened).
 */
import type { HerdrClient } from "../client/herdr.ts";
import { closeTopology, TARGET_NOT_FOUND } from "../client/topology.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { describeAgents, describeAvailable } from "./format.ts";
import type { AgentInfo, SessionSnapshot, Topology } from "../herdr-types.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import type { LaunchRecord, LaunchRegistry } from "../lifecycle/launches.ts";
import type { OwnedRecord, OwnedRegistry } from "../lifecycle/owned.ts";
import type { CloseOutcome, DispatchRegistry } from "../lifecycle/registry.ts";

export interface CloseArgs {
	targets?: string[];
	force?: boolean;
}

/** What the dispatch-only close needs: the herdr client, the lifecycle that owns the records, the registry. */
export interface CloseDeps {
	client: HerdrClient;
	lifecycle: DispatchLifecycle;
	registry: DispatchRegistry;
}

/** What `herdr_close` needs: the above plus the openings/runs and the launches of this session, and where this session's own pane is. */
export interface CloseAllDeps extends CloseDeps {
	owned: OwnedRegistry;
	/** What `herdr_launch` started (#56): closed by name without `force`. */
	launches: LaunchRegistry;
	/** This pi's environment: `HERDR_PANE_ID` is never closed (the model would kill itself). */
	env?: Record<string, string | undefined>;
}

const NOT_FOUND = new Set([...TARGET_NOT_FOUND, "agent_not_found"]);

/** Something herdr has right now, by id or label; `agents` = what lives in it (an agent per pane). */
interface Found {
	kind: "workspace" | "tab" | "pane";
	id: string;
	label: string;
	workspaceId: string;
	agents: AgentInfo[];
	/** True when this session's own pane is inside. */
	holdsOwnPane: boolean;
}

/**
 * #69 (M1): where an unlocated record may be looked up — only the kind its topology creates, and a tab only
 * in this session's workspace (where a tab launch creates it). A label some other kind merely shares authorizes nothing.
 */
interface Restriction {
	kind: Topology;
	workspaceId: string | undefined;
}

function findIn(snapshot: SessionSnapshot, target: string, ownPane: string | undefined, restriction?: Restriction): Found | undefined {
	const agentsIn = (paneIds: string[]) => snapshot.agents.filter((a) => paneIds.includes(a.pane_id));
	const inScope = (kind: Found["kind"], workspaceId: string): boolean => restriction === undefined || (restriction.kind === kind && (kind === "workspace" || workspaceId === restriction.workspaceId));
	// Under a restriction only a label counts: the name of an unlocated record is what it was created with, never an id.
	const named = (id: string, label: string): boolean => (restriction === undefined ? id === target || label === target : label === target);
	const ws = snapshot.workspaces.find((w) => inScope("workspace", w.workspace_id) && named(w.workspace_id, w.label));
	if (ws) {
		const paneIds = snapshot.panes.filter((p) => p.workspace_id === ws.workspace_id).map((p) => p.pane_id);
		return { kind: "workspace", id: ws.workspace_id, label: ws.label, workspaceId: ws.workspace_id, agents: agentsIn(paneIds), holdsOwnPane: paneIds.includes(ownPane ?? "\u0000") };
	}
	const tab = snapshot.tabs.find((t) => inScope("tab", t.workspace_id) && named(t.tab_id, t.label));
	if (tab) {
		const paneIds = snapshot.panes.filter((p) => p.tab_id === tab.tab_id).map((p) => p.pane_id);
		return { kind: "tab", id: tab.tab_id, label: tab.label, workspaceId: tab.workspace_id, agents: agentsIn(paneIds), holdsOwnPane: paneIds.includes(ownPane ?? "\u0000") };
	}
	// A pane carries no label (a split gets none): an unlocated pane launch is never resolved here — looked up by hand, closed by its id.
	if (restriction !== undefined) return undefined;
	const agent = snapshot.agents.find((a) => a.name === target);
	const paneId = agent?.pane_id ?? target;
	const pane = snapshot.panes.find((p) => p.pane_id === paneId);
	if (pane) return { kind: "pane", id: pane.pane_id, label: pane.label ?? "", workspaceId: pane.workspace_id, agents: agentsIn([pane.pane_id]), holdsOwnPane: pane.pane_id === ownPane };
	return undefined;
}

function alive(found: Found): string {
	return found.agents.length > 0 ? describeAgents(found.agents) : "un panel sin agente (un shell)";
}

function naming(found: Found): string {
	return `${found.kind} ${found.id}${found.label ? ` "${found.label}"` : ""}`;
}

/**
 * #69 (M1): what the lookup of an unlocated record searched when it found nothing — its own kind only (a tab, in
 * this session's workspace), and for a pane nothing at all (a split carries no label). The line names that kind,
 * not «nada en herdr».
 */
function nothingNamed(rec: LaunchRecord): string {
	switch (rec.topology) {
		case "workspace":
			return "ningún workspace lleva su nombre";
		case "tab":
			return "ningún tab de esta workspace lleva su nombre";
		case "pane":
			return "un panel no lleva nombre (no se busca por él)";
	}
}

export function renderClose(outcome: CloseOutcome): string {
	switch (outcome.outcome) {
		case "closed":
			return `${outcome.name} cerrado (${outcome.topology} ${outcome.targetId})${outcome.notes && outcome.notes.length > 0 ? ` — ${outcome.notes.join("; ")}` : ""}`;
		case "already-closed":
			return `${outcome.name} ya estaba cerrado`;
		case "close-failed":
			return `${outcome.name} NO cerrado — ${outcome.error}${outcome.notes && outcome.notes.length > 0 ? ` — ${outcome.notes.join("; ")}` : ""}`;
		case "unknown":
			return `${outcome.name} no es un despacho de esta sesión (vivos: ${outcome.live.length > 0 ? outcome.live.join(", ") : "ninguno"})`;
	}
}

/** Names or pane_ids of this session's dispatches; a pane_id resolves to the agent name first. */
export function resolveTargets(registry: DispatchRegistry, raw: string[]): string[] {
	return raw.map((target) => registry.findByPane(target)?.agent ?? target);
}

/** Dispatches only (the #34 contract, kept for callers that have no `OwnedRegistry`): `herdr_close` itself is `closeTargets`. */
export async function closeDispatches(deps: CloseDeps, args: CloseArgs): Promise<string> {
	const { client, lifecycle, registry } = deps;
	const raw = (args.targets ?? []).map((t) => t.trim()).filter((t) => t !== "");
	if (raw.length === 0) {
		throw HerdrToolsError.validation("herdr_close targets", "vacío — pasa el nombre de un agente despachado por esta sesión (o su pane_id)");
	}
	// Spec §4: every tool fails with `sin herdr` outside herdr, even when its answer would not need herdr.
	await client.ensureAvailable();
	const lines: string[] = [];
	for (const name of resolveTargets(registry, raw)) {
		lines.push(renderClose(await lifecycle.close(name)));
	}
	return lines.join("\n");
}

/** One line per target, in order; a target's failure is its line, never a throw. */
export async function closeTargets(deps: CloseAllDeps, args: CloseArgs): Promise<string> {
	const { client, lifecycle, registry, owned } = deps;
	const raw = (args.targets ?? []).map((t) => t.trim()).filter((t) => t !== "");
	if (raw.length === 0) {
		throw HerdrToolsError.validation("herdr_close targets", "vacío — pasa agentes despachados, paneles/tab/workspaces abiertos por esta sesión (ids o labels), o cualquier objetivo con force:true");
	}
	const force = args.force === true;
	// Spec §4: every tool fails with `sin herdr` outside herdr, even when its answer would not need herdr.
	await client.ensureAvailable();
	const lines: string[] = [];
	let snapshot: SessionSnapshot | undefined;
	const snapshotOf = async (): Promise<SessionSnapshot> => (snapshot ??= await client.snapshot());
	for (const target of raw) {
		// 1. A dispatch of this session (by agent name or its pane_id): the lifecycle closes it, whatever `force` says.
		const dispatch = registry.findByPane(target);
		if (dispatch) {
			lines.push(renderClose(await lifecycle.close(dispatch.agent)));
			continue;
		}
		// 2. An opening / run pane of this session.
		const mine = owned.find(target);
		if (mine) {
			lines.push(await closeOwn(client, owned, mine, force, await snapshotOf()));
			continue;
		}
		// 3. An agent this session launched (#56): closed by name, whatever `force` says.
		const launched = deps.launches.find(target);
		if (launched) {
			lines.push(await closeLaunched(client, deps.launches, launched));
			continue;
		}
		// One whose creation is still in flight has no location yet (`find` skips it): nothing to close — not even with `force`.
		if (deps.launches.pending(target)) {
			lines.push(`${target} aún no existe en herdr — se está creando; reinténtalo`);
			continue;
		}
		// 4. Anything else in herdr. An unlocated record (#69) is looked up by its label, on its own kind only (M1).
		const unlocated = deps.launches.unlocated(target);
		const snapshot = await snapshotOf();
		const found = findIn(snapshot, target, deps.env?.HERDR_PANE_ID, unlocated ? { kind: unlocated.topology, workspaceId: deps.env?.HERDR_WORKSPACE_ID } : undefined);
		if (!found) {
			if (unlocated && force) {
				// m2 (#69): the model forces it — the remedy (looked up and closed by id) was followed, or nothing was ever created: the record ends, like an opening whose target is gone.
				deps.launches.markClosed(unlocated);
				lines.push(`${target} marcado cerrado — ${nothingNamed(unlocated)} y se cerró con force (¿cerrado a mano por su id?); nombre liberado`);
				continue;
			}
			lines.push(
				unlocated
					? `${target} NO cerrado — su creación respondió mal formada y no dejó su id (${unlocated.note}); ${nothingNamed(unlocated)}: búscalo con herdr_status y ciérralo con force:true por su id — sigue siendo de esta sesión`
					: `${target} no existe — ${listing(snapshot)}`,
			);
			continue;
		}
		if (found.holdsOwnPane) {
			lines.push(
				found.kind === "pane"
					? `${target} NO cerrado — es tu propio panel: no te cierres a ti mismo`
					: `${target} NO cerrado — contiene tu propio panel (${deps.env?.HERDR_PANE_ID}): cierra los demás pane_ids uno a uno`,
			);
			continue;
		}
		if (!force && !unlocated) {
			lines.push(`${target} NO cerrado — no lo creó esta sesión (${naming(found)}) y hay vivo ahí: ${alive(found)}; usa force:true para cerrarlo igual`);
			continue;
		}
		if (unlocated) {
			// #69: this session did create it — herdr just never said where; the label says, and the record ends with it.
			lines.push(await closeLaunched(client, deps.launches, unlocated, { topology: found.kind, targetId: found.id }));
			continue;
		}
		try {
			await closeTopology(client, { topology: found.kind, targetId: found.id });
			lines.push(`${target} cerrado (${found.kind} ${found.id})${freedUnlocated(deps.launches, found, deps.env?.HERDR_WORKSPACE_ID)}`);
		} catch (err) {
			lines.push(`${target} NO cerrado — ${withoutPrefix(err)}`);
		}
	}
	return lines.join("\n");
}

/**
 * m2 (#69): the remedy of an unlocated record is to close what it left by id, with `force` — the record ends with
 * that close, or its name would stay reserved for the session. Which record it was cannot be read off the id: the one
 * unlocated record of that topology, sitting where this session's launches create (a tab or pane in the session's own
 * workspace), or the one named by what was closed. With more candidates and no name nothing is guessed: they stay.
 */
function freedUnlocated(launches: LaunchRegistry, found: Found, ownWorkspace: string | undefined): string {
	const candidates = launches.unlocatedOf(found.kind).filter((r) => found.kind === "workspace" || found.workspaceId === ownWorkspace);
	const rec = candidates.length === 1 ? candidates[0] : candidates.find((r) => r.name === found.label);
	if (rec === undefined) return "";
	launches.markClosed(rec);
	return `; ${rec.name} marcado cerrado (lanzado sin id: su creación respondió mal formada)`;
}

/** Panes an owned record closes: its own pane, every pane of its tab, or of its workspace — what `closeTopology` will take. */
function panesOfRecord(snapshot: SessionSnapshot, rec: OwnedRecord): string[] {
	return snapshot.panes
		.filter((p) => (rec.topology === "pane" ? p.pane_id === rec.targetId : rec.topology === "tab" ? p.tab_id === rec.targetId : p.workspace_id === rec.targetId))
		.map((p) => p.pane_id);
}

/** Own opening / run: closed without `force` unless an agent lives anywhere in what gets closed (somebody started one there) — then named, like any refusal. */
async function closeOwn(client: HerdrClient, owned: OwnedRegistry, rec: OwnedRecord, force: boolean, snapshot: SessionSnapshot): Promise<string> {
	const paneIds = panesOfRecord(snapshot, rec);
	const agents = snapshot.agents.filter((a) => paneIds.includes(a.pane_id));
	if (agents.length > 0 && !force) {
		return `${rec.targetId} NO cerrado — es de esta sesión pero hay vivo ahí: ${describeAgents(agents)}; usa force:true para cerrarlo igual`;
	}
	try {
		await closeTopology(client, rec);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			// Already gone from herdr (closed by hand): nothing to close, the record just ends.
			owned.markClosed(rec);
			return `${rec.targetId} ya no existe en herdr (¿cerrado a mano?) — marcado cerrado`;
		}
		return `${rec.targetId} NO cerrado — ${withoutPrefix(err)}; sigue siendo de esta sesión: reinténtalo`;
	}
	owned.markClosed(rec);
	return `${rec.targetId} cerrado (${rec.topology} ${rec.targetId})`;
}

/** A launched agent (#56): its topology is closed without `force` — closing it is what the record is for. `target` overrides the record's own location (#69: an unlocated record resolved by its label). */
async function closeLaunched(client: HerdrClient, launches: LaunchRegistry, rec: LaunchRecord, target: { topology: Topology; targetId: string } = rec): Promise<string> {
	try {
		await closeTopology(client, target);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			launches.markClosed(rec);
			return `${rec.name} ya no existe en herdr (¿cerrado a mano?) — marcado cerrado`;
		}
		return `${rec.name} NO cerrado — ${withoutPrefix(err)}; sigue siendo de esta sesión: reinténtalo`;
	}
	launches.markClosed(rec);
	return `${rec.name} cerrado (${target.topology} ${target.targetId})`;
}

function listing(snapshot: SessionSnapshot): string {
	const workspaces = snapshot.workspaces.map((w) => `${w.workspace_id} "${w.label}"`).join(", ");
	const tabs = snapshot.tabs.map((t) => t.tab_id).join(", ");
	return `workspaces: ${workspaces}; tabs: ${tabs}; ${describeAvailable(snapshot)}`;
}
