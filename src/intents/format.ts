/**
 * Shared rendering helpers for the intents: everything the model reads is built
 * here (tree lines, agent descriptions, clean last-lines window).
 */
import { HerdrToolsError } from "../errors.ts";
import type { AgentInfo, PaneInfo, ReadSource, SessionSnapshot } from "../herdr-types.ts";
import { cleanAgentRead } from "../readclean.ts";

/** Prepended when an agent is working and what we show is its visible screen
 * (herdr refuses `agent.read` with `agent_not_idle` beyond the visible area). */
export const WORKING_MARKER = "(agente working — pantalla visible)";

/** Error text without the `herdr-tools: ` prefix (callers add their own). */
export function withoutPrefix(err: unknown): string {
	const msg = (err as Error).message;
	return msg.startsWith("herdr-tools: ") ? msg.slice("herdr-tools: ".length) : msg;
}

/** Hard cap on raw lines requested per read (the model never needs more). */
export const MAX_RAW_LINES = 2000;

const READ_SOURCES: readonly ReadSource[] = ["visible", "recent", "recent_unwrapped", "detection"];

/** `lines` argument: integer ≥ 0 (default when undefined). */
export function parseLines(value: unknown, fallback: number, what: string): number {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw HerdrToolsError.validation(what, `debe ser un entero ≥ 0 (recibido ${typeof value === "object" ? JSON.stringify(value) : String(value)})`);
	}
	return value;
}

export function parseSource(value: unknown, what: string): ReadSource | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || !READ_SOURCES.includes(value as ReadSource)) {
		throw HerdrToolsError.validation(what, `debe ser uno de ${READ_SOURCES.join("|")} (recibido ${String(value)})`);
	}
	return value as ReadSource;
}

/** Raw window to ask herdr for so that cleaning still leaves `lines` clean lines. */
export function rawWindowFor(lines: number): number {
	return Math.min(MAX_RAW_LINES, lines * 3 + 20);
}

/** Last `lines` clean lines of a raw read: leading blanks of the window dropped and
 * the common leading-space prefix (pi's box margin) removed. */
export function lastCleanLines(raw: string, lines: number): string[] {
	if (lines <= 0) return [];
	const cleaned = cleanAgentRead(raw);
	if (cleaned === "") return [];
	const kept = cleaned.split("\n").slice(-lines);
	while (kept.length > 0 && kept[0].trim() === "") kept.shift();
	return dedent(kept);
}

/** Strips the longest run of leading spaces shared by every non-blank line. */
function dedent(lines: string[]): string[] {
	const indents = lines.filter((l) => l.trim() !== "").map((l) => l.match(/^ */)![0].length);
	const common = indents.length > 0 ? Math.min(...indents) : 0;
	return common === 0 ? lines : lines.map((l) => l.slice(common));
}

export function tilde(path: string | null | undefined, home: string | undefined): string {
	if (!path) return "";
	return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

/** `● name kind pane state cwd "title"` (spec §4); an unnamed agent is addressed by
 * its pane_id, so the pane is not repeated. */
export function agentLine(agent: AgentInfo, home: string | undefined): string {
	const title = agent.title ? ` "${agent.title}"` : "";
	const where = agent.name ? `${agent.name} ${agent.agent ?? "?"} ${agent.pane_id}` : `${agent.pane_id} ${agent.agent ?? "?"}`;
	return `● ${where} ${agent.agent_status} ${tilde(agent.cwd, home)}${title}`;
}

/** `○ pane (sin agente) cwd`. */
export function barePaneLine(pane: PaneInfo, home: string | undefined): string {
	return `○ ${pane.pane_id} (sin agente) ${tilde(pane.cwd, home)}`;
}

export function workspaceLine(ws: SessionSnapshot["workspaces"][number]): string {
	return `workspace ${ws.workspace_id} "${ws.label}"${ws.focused ? " (focused)" : ""} · ${ws.tab_count} tab${ws.tab_count === 1 ? "" : "s"} · ${ws.pane_count} paneles · ${ws.agent_status}`;
}

export function tabLine(tab: SessionSnapshot["tabs"][number], workspace?: SessionSnapshot["workspaces"][number]): string {
	const ws = workspace ? ` · workspace ${workspace.workspace_id} "${workspace.label}"` : "";
	return `tab ${tab.tab_id} "${tab.label}"${tab.focused ? " (focused)" : ""} · ${tab.pane_count} paneles${ws}`;
}

/** Extra facts for the scoped view of one agent (each line already indented by 2). */
export function agentDetailLines(agent: AgentInfo, location: string, home: string | undefined): string[] {
	const yesNo = (v: boolean | undefined) => (v ? "sí" : "no");
	const facts = [
		`focused: ${yesNo(agent.focused)}`,
		`interactive_ready: ${yesNo(agent.interactive_ready)}`,
		`state_change_seq: ${agent.state_change_seq ?? "?"}`,
	];
	if (agent.completion_seq !== undefined && agent.completion_seq !== null) facts.push(`completion_seq: ${agent.completion_seq}`);
	if (agent.state_labels && Object.keys(agent.state_labels).length > 0) {
		facts.push(`state_labels: ${Object.entries(agent.state_labels).map(([k, v]) => `${k}=${v}`).join(", ")}`);
	}
	const lines = [`  ${location} · ${facts.join(" · ")}`];
	const terminal = agent.terminal_title_stripped ?? agent.terminal_title ?? null;
	if (terminal) lines.push(`  terminal: ${terminal}`);
	if (agent.agent_session) lines.push(`  session: ${agent.agent_session.source} ${agent.agent_session.value}`);
	if (agent.foreground_cwd && agent.foreground_cwd !== agent.cwd) lines.push(`  foreground_cwd: ${tilde(agent.foreground_cwd, home)}`);
	return lines;
}

/** One-line listing for error messages: `alpha (w1:p1, pi, working), w2:p2 (claude, done, sin nombre)`. */
export function describeAgents(agents: AgentInfo[]): string {
	if (agents.length === 0) return "(ninguno)";
	return agents
		.map((a) => (a.name ? `${a.name} (${a.pane_id}, ${a.agent ?? "?"}, ${a.agent_status})` : `${a.pane_id} (${a.agent ?? "?"}, ${a.agent_status}, sin nombre)`))
		.join(", ");
}

/** Panes that carry no agent: `w1:p2`. */
export function barePaneIds(snapshot: SessionSnapshot): string[] {
	const withAgent = new Set(snapshot.agents.map((a) => a.pane_id));
	return snapshot.panes.filter((p) => !withAgent.has(p.pane_id)).map((p) => p.pane_id);
}
