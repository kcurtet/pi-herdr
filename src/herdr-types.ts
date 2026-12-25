/**
 * Hand-written subset of the herdr socket API (v0.9.5, protocol 22), shaped from
 * `herdr api schema` and verified against the live server. Only what this
 * extension uses; optional fields are optional here because herdr OMITS them
 * when empty (no `"name": null` on the wire) — never assume presence.
 *
 * No dependency on the herdr package: this file is the contract.
 */

/** Protocol this extension speaks; checked on every `ping`. */
export const EXPECTED_PROTOCOL = 22;

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
export type ReadSource = "visible" | "recent" | "recent_unwrapped" | "detection";
export type ReadFormat = "text" | "ansi";

export interface AgentSessionInfo {
	source: string;
	agent: string;
	kind: string;
	value: string;
}

/** Fields shared by `PaneInfo` and `AgentInfo`. */
interface PaneCore {
	terminal_id: string;
	workspace_id: string;
	tab_id: string;
	pane_id: string;
	focused: boolean;
	agent_status: AgentStatus;
	revision: number;
	agent?: string | null;
	cwd?: string | null;
	foreground_cwd?: string | null;
	title?: string | null;
	display_agent?: string | null;
	terminal_title?: string | null;
	terminal_title_stripped?: string | null;
	agent_session?: AgentSessionInfo | null;
	state_labels?: Record<string, string>;
	tokens?: Record<string, string>;
}

export interface PaneInfo extends PaneCore {
	label?: string | null;
	restore_error?: string | null;
}

export interface AgentInfo extends PaneCore {
	name?: string | null;
	interactive_ready?: boolean;
	launch_pending?: boolean;
	screen_detection_skipped?: boolean;
	state_change_seq?: number;
	completion_seq?: number | null;
}

export interface TabInfo {
	tab_id: string;
	workspace_id: string;
	number: number;
	label: string;
	focused: boolean;
	pane_count: number;
	agent_status: AgentStatus;
}

export interface WorkspaceWorktreeInfo {
	repo_key: string;
	repo_name: string;
	repo_root: string;
	checkout_path: string;
	is_linked_worktree: boolean;
}

export interface WorkspaceInfo {
	workspace_id: string;
	number: number;
	label: string;
	focused: boolean;
	pane_count: number;
	tab_count: number;
	active_tab_id: string;
	agent_status: AgentStatus;
	tokens?: Record<string, string>;
	worktree?: WorkspaceWorktreeInfo | null;
}

export interface SessionSnapshot {
	version: string;
	protocol: number;
	focused_workspace_id: string | null;
	focused_tab_id: string | null;
	focused_pane_id: string | null;
	workspaces: WorkspaceInfo[];
	tabs: TabInfo[];
	panes: PaneInfo[];
	/** Layout snapshots are not used by the extension; kept opaque. */
	layouts: unknown[];
	agents: AgentInfo[];
}

export interface PaneReadResult {
	pane_id: string;
	workspace_id: string;
	tab_id: string;
	source: ReadSource;
	format: ReadFormat;
	text: string;
	revision: number;
	truncated: boolean;
}

export interface ServerCapabilities {
	live_handoff: boolean;
	detached_server_daemon?: boolean;
	health_check?: boolean;
	surface_interest?: boolean;
	ssh_agent_registration?: boolean;
	endpoint_protocol_generation?: number | null;
}

export interface Pong {
	type: "pong";
	version: string;
	protocol: number;
	capabilities?: ServerCapabilities | null;
}

/** Wire envelopes: request `{id, method, params}` → `{id, result}` | `{id, error:{code, message}}`. */
export interface RequestEnvelope<P> {
	id: string;
	method: string;
	params: P;
}

export interface ErrorBody {
	code: string;
	message: string;
}

export type ResponseEnvelope<R> = { id: string; result: R } | { id: string; error: ErrorBody };

/** Result variants used so far (the `type` discriminator is what herdr sends). */
export interface SessionSnapshotResult {
	type: "session_snapshot";
	snapshot: SessionSnapshot;
}

export interface PaneReadResultValue {
	type: "pane_read";
	read: PaneReadResult;
}

export interface AgentListResult {
	type: "agent_list";
	agents: AgentInfo[];
}

export interface AgentInfoResult {
	type: "agent_info";
	agent: AgentInfo;
}

// ---- Minimal runtime guards (the wire is `unknown` until proven otherwise) ----

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAgentStatus(value: unknown): value is AgentStatus {
	return value === "idle" || value === "working" || value === "blocked" || value === "done" || value === "unknown";
}

/** Pane ids look like `w5Q:p2`; agent names never contain `:` (`^[a-z][a-z0-9_-]{0,31}$`). */
export function looksLikePaneId(target: string): boolean {
	return /^[A-Za-z0-9_]+:[A-Za-z0-9_]+$/.test(target);
}
