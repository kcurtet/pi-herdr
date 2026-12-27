/**
 * `herdr_status` — how everything (or one branch) is going.
 *
 * No scope: workspaces → tabs → panes tree; `● name kind pane state cwd "title"`
 * per agent followed by its last clean lines; bare panes as `○`.
 * Scope (workspace_id | tab_id | pane_id | agent name): that branch only, with
 * the agent's details and its recent lines.
 *
 * Source of truth is the snapshot (one read); each listed agent is then read
 * through `agent.read` when `lines > 0` (at most STATUS_MAX_AGENT_READS).
 * "Recent events" in this ticket = the agent's last lines; the event
 * subscription that will feed a real event log arrives with `src/state/` (#34).
 */
import { readWithWorkingFallback, type HerdrReadClient } from "../client/herdr.ts";
import { HerdrToolsError, HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import { machinesLine, type MachineLister } from "../machine.ts";
import type { AgentInfo, PaneInfo, SessionSnapshot } from "../herdr-types.ts";
import { agentDetailLines, agentLine, barePaneLine, parseLines, tabLine, watchedMark, workspaceLine, WORKING_MARKER } from "./format.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";

export const STATUS_DEFAULT_LINES = 15;
export const STATUS_MAX_AGENT_READS = 20;

export interface StatusArgs {
	scope?: string;
	lines?: number;
}

export interface StatusEnv {
	/** `$HOME`, to shorten cwd paths. */
	home?: string;
	/** The session's watches (#35): those agents are marked `(vigilado[, keep])`. */
	watches?: readonly { paneId: string; keep: boolean }[];
	/** Panes this session opened without an agent (#37): marked `(abierto por esta sesión)` / `(run de esta sesión)`. */
	owned?: readonly { paneId: string; kind: "opening" | "run" }[];
	/** Agents this session launched (#56): marked `(lanzado por esta sesión)`. */
	launched?: readonly { paneId: string }[];
	/** The saved machines for the last line of the full tree (#58); absent → no such line (a machine's own tree). */
	machines?: MachineLister;
}

type View = { kind: "all" } | { kind: "workspace"; id: string } | { kind: "tab"; id: string } | { kind: "pane"; id: string };
type AgentRead = string[] | { error: string };
interface Reads {
	byPane: Map<string, AgentRead>;
	/** Agents in view beyond STATUS_MAX_AGENT_READS (not read). */
	truncated: number;
}

export async function status(client: HerdrReadClient, args: StatusArgs, env: StatusEnv = {}): Promise<string> {
	const lines = parseLines(args.lines, STATUS_DEFAULT_LINES, "herdr_status lines");
	const snapshot = await client.snapshot();
	const scope = (args.scope ?? "").trim();
	const view: View = scope ? resolveScope(snapshot, scope) : { kind: "all" };
	const reads = await readAgentsInView(client, snapshot, view, lines);

	const out: string[] = [];
	if (view.kind === "all") {
		out.push(
			`herdr ${snapshot.version} · ${snapshot.workspaces.length} workspaces · ${snapshot.panes.length} paneles · ${snapshot.agents.length} agentes · foco ${snapshot.focused_pane_id ?? "—"}`,
			"",
		);
		for (const ws of snapshot.workspaces) out.push(...renderWorkspace(snapshot, ws.workspace_id, reads, lines, env));
	} else if (view.kind === "workspace") {
		out.push(...renderWorkspace(snapshot, view.id, reads, lines, env));
	} else if (view.kind === "tab") {
		const tab = snapshot.tabs.find((t) => t.tab_id === view.id);
		if (tab) {
			const ws = snapshot.workspaces.find((w) => w.workspace_id === tab.workspace_id);
			out.push(tabLine(tab, ws));
			for (const pane of panesOf(snapshot, tab.tab_id)) out.push(...renderPane(snapshot, pane, 2, 4, reads.byPane, lines, env, false));
		}
	} else {
		const pane = snapshot.panes.find((p) => p.pane_id === view.id);
		if (pane) out.push(...renderPane(snapshot, pane, 0, 4, reads.byPane, lines, env, true));
	}
	if (reads.truncated > 0) {
		out.push(`(+${reads.truncated} agentes sin leer: herdr_status lee como máximo ${STATUS_MAX_AGENT_READS} — usa scope)`);
	}
	if (view.kind === "all" && env.machines) out.push(await machinesLine(env.machines));
	return out.join("\n");
}

function resolveScope(snapshot: SessionSnapshot, scope: string): View {
	if (snapshot.workspaces.some((w) => w.workspace_id === scope)) return { kind: "workspace", id: scope };
	if (snapshot.tabs.some((t) => t.tab_id === scope)) return { kind: "tab", id: scope };
	if (snapshot.panes.some((p) => p.pane_id === scope)) return { kind: "pane", id: scope };
	const agent = snapshot.agents.find((a) => a.name === scope);
	if (agent) return { kind: "pane", id: agent.pane_id };
	const workspaces = snapshot.workspaces.map((w) => `${w.workspace_id} "${w.label}"`).join(", ");
	const tabs = snapshot.tabs.map((t) => t.tab_id).join(", ");
	const named = snapshot.agents.filter((a) => a.name).map((a) => `${a.name} (${a.pane_id})`).join(", ");
	throw HerdrToolsError.validation(
		`herdr_status scope "${scope}"`,
		`no existe; workspaces: ${workspaces}; tabs: ${tabs}; agentes: ${named || "(ninguno con nombre)"}`,
	);
}

function panesOf(snapshot: SessionSnapshot, tabId: string): PaneInfo[] {
	return snapshot.panes.filter((p) => p.tab_id === tabId);
}

function agentsByPane(snapshot: SessionSnapshot): Map<string, AgentInfo> {
	return new Map(snapshot.agents.map((a) => [a.pane_id, a]));
}

/** Reads the agents of the view in tree order (≤ STATUS_MAX_AGENT_READS); one failure never hides the tree. */
async function readAgentsInView(client: HerdrReadClient, snapshot: SessionSnapshot, view: View, lines: number): Promise<Reads> {
	const reads: Reads = { byPane: new Map(), truncated: 0 };
	if (lines === 0) return reads;
	let paneIds: string[];
	if (view.kind === "all") {
		paneIds = snapshot.panes.map((p) => p.pane_id);
	} else if (view.kind === "workspace") {
		const tabs = new Set(snapshot.tabs.filter((t) => t.workspace_id === view.id).map((t) => t.tab_id));
		paneIds = snapshot.panes.filter((p) => tabs.has(p.tab_id)).map((p) => p.pane_id);
	} else if (view.kind === "tab") {
		paneIds = panesOf(snapshot, view.id).map((p) => p.pane_id);
	} else {
		paneIds = [view.id];
	}
	const byPane = agentsByPane(snapshot);
	const toRead = paneIds.filter((id) => byPane.has(id));
	reads.truncated = Math.max(0, toRead.length - STATUS_MAX_AGENT_READS);
	const rawLines = rawWindowFor(lines);
	for (const paneId of toRead.slice(0, STATUS_MAX_AGENT_READS)) {
		try {
			const output = await readWithWorkingFallback(client, { rawLines, paneId }, () => client.readAgent(paneId, { rawLines }));
			const kept = lastCleanLines(output.text, lines);
			reads.byPane.set(paneId, output.kind === "visible" ? [WORKING_MARKER, ...kept] : kept);
		} catch (err) {
			if (err instanceof HerdrUnavailableError) throw err;
			reads.byPane.set(paneId, { error: withoutPrefix(err) });
		}
	}
	return reads;
}

function renderWorkspace(snapshot: SessionSnapshot, workspaceId: string, reads: Reads, lines: number, env: StatusEnv): string[] {
	const ws = snapshot.workspaces.find((w) => w.workspace_id === workspaceId);
	if (!ws) return [];
	const out = [workspaceLine(ws)];
	for (const tab of snapshot.tabs.filter((t) => t.workspace_id === workspaceId)) {
		out.push(`  ${tabLine(tab)}`);
		for (const pane of panesOf(snapshot, tab.tab_id)) out.push(...renderPane(snapshot, pane, 4, 6, reads.byPane, lines, env, false));
	}
	return out;
}

function renderPane(
	snapshot: SessionSnapshot,
	pane: PaneInfo,
	indent: number,
	outIndent: number,
	reads: Map<string, AgentRead>,
	lines: number,
	env: StatusEnv,
	detail: boolean,
): string[] {
	const pad = " ".repeat(indent);
	const outPad = " ".repeat(outIndent);
	const agent = agentsByPane(snapshot).get(pane.pane_id);
	if (!agent) {
		const own = env.owned?.find((o) => o.paneId === pane.pane_id);
		const head = `${pad}${barePaneLine(pane, env.home)}${own ? (own.kind === "run" ? " (run de esta sesión)" : " (abierto por esta sesión)") : ""}`;
		return detail ? [head, `${pad}  ${locationLine(snapshot, pane)} · focused: ${pane.focused ? "sí" : "no"}`] : [head];
	}
	const watch = env.watches?.find((w) => w.paneId === pane.pane_id);
	const launched = env.launched?.some((l) => l.paneId === pane.pane_id);
	const mark = watch ? watchedMark(watch) : launched ? "(lanzado por esta sesión)" : undefined;
	const out = [`${pad}${agentLine(agent, env.home, mark)}`, ...(detail ? agentDetailLines(agent, locationLine(snapshot, pane), env.home).map((l) => `${pad}${l}`) : [])];
	if (lines === 0) return out;
	const read = reads.get(pane.pane_id);
	if (!read) return out;
	if ("error" in read) return [...out, `${outPad}(salida no disponible: ${read.error})`];
	if (read.length === 0) return [...out, `${outPad}(sin salida)`];
	return [...out, ...read.map((l) => `${outPad}${l}`)];
}

function locationLine(snapshot: SessionSnapshot, pane: PaneInfo): string {
	const ws = snapshot.workspaces.find((w) => w.workspace_id === pane.workspace_id);
	return `workspace ${pane.workspace_id}${ws ? ` "${ws.label}"` : ""} · tab ${pane.tab_id}`;
}
