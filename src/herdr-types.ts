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

/** Where a dispatched agent lives (spec §4.2 `topology`). */
export type Topology = "tab" | "pane" | "workspace";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
export type ReadSource = "visible" | "recent" | "recent_unwrapped" | "detection";
export type ReadFormat = "text" | "ansi";

export type AgentSessionInfo = {
	source: string;
	agent: string;
	kind: string;
	value: string;
};

/** Fields shared by `PaneInfo` and `AgentInfo`. */
type PaneCore = {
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
};

export type PaneInfo = PaneCore & {
	label?: string | null;
	restore_error?: string | null;
};

export type AgentInfo = PaneCore & {
	name?: string | null;
	interactive_ready?: boolean;
	launch_pending?: boolean;
	screen_detection_skipped?: boolean;
	state_change_seq?: number;
	completion_seq?: number | null;
};

export type TabInfo = {
	tab_id: string;
	workspace_id: string;
	number: number;
	label: string;
	focused: boolean;
	pane_count: number;
	agent_status: AgentStatus;
};

export type WorkspaceWorktreeInfo = {
	repo_key: string;
	repo_name: string;
	repo_root: string;
	checkout_path: string;
	is_linked_worktree: boolean;
};

export type WorkspaceInfo = {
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
};

export type SessionSnapshot = {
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
};

export type PaneReadResult = {
	pane_id: string;
	workspace_id: string;
	tab_id: string;
	source: ReadSource;
	format: ReadFormat;
	text: string;
	revision: number;
	truncated: boolean;
};

/** `match` of `pane.wait_for_output` (schema `OutputMatch`, a oneOf): `glob` is refused by the live server with `invalid_request` (verified). */
export type OutputMatch = { type: "substring" | "regex"; value: string };

/** Result of `pane.wait_for_output` when a line matched (schema `output_matched`). Verified live: on timeout herdr answers the ERROR `code:"timeout"` instead — there is no result without `matched_line`. */
export type OutputMatched = {
	type: "output_matched";
	pane_id: string;
	revision: number;
	matched_line: string | null;
	read: PaneReadResult;
};

/** `keys` of `pane.send_keys` / `agent.send_keys`: an ARRAY (a bare string is `invalid_request`), each key in the syntax `KEY_SYNTAX` describes (verified live, #37). */
export type SendKeysParams = { keys: string[] };

export type ServerCapabilities = {
	live_handoff: boolean;
	detached_server_daemon?: boolean;
	health_check?: boolean;
	surface_interest?: boolean;
	ssh_agent_registration?: boolean;
	endpoint_protocol_generation?: number | null;
};

export type Pong = {
	type: "pong";
	version: string;
	protocol: number;
	capabilities?: ServerCapabilities | null;
};

/**
 * Subscription entry of `events.subscribe`. Verified live (herdr 0.9.5): the three
 * per-pane kinds (`pane.agent_status_changed`, `pane.output_matched`,
 * `pane.scroll_changed`) REQUIRE `pane_id`; every other kind is global. There is
 * no global "agent status changed" subscription — a watcher subscribes per pane.
 */
export type Subscription = { type: string; pane_id?: string };

/**
 * What herdr pushes on a subscription connection: one JSON line per event.
 * Verified live: `event` is the underscored `EventKind` (`tab_closed`, …) and
 * `data` carries the event's own `type` field. The extension treats every line as
 * an invalidation signal only (spec §6.2) — `data` is never acted upon.
 * `events_lost` is not in the 0.9.5 schema; accepted defensively as a signal.
 */
export type EventEnvelope = { event: string; data: unknown };

/** Request envelope `{id, method, params}`; the answer is `{id, result}` or `{id, error:{code, message}}`. */
export type RequestEnvelope<P> = {
	id: string;
	method: string;
	params: P;
};

// ---- Minimal runtime guards (the wire is `unknown` until proven otherwise) ----

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every `source` herdr accepts for reads (schema `ReadSource`); the one list, used by guards and error messages. */
export const READ_SOURCES = ["visible", "recent", "recent_unwrapped", "detection"] as const satisfies readonly ReadSource[];

export function isReadSource(value: unknown): value is ReadSource {
	return typeof value === "string" && (READ_SOURCES as readonly string[]).includes(value);
}

/** How much of an unexpected payload an error message quotes. */
export const PEEK_CHARS = 120;

/** Short, JSON-safe rendering of an unexpected payload for error messages. */
export function peek(value: unknown, max = PEEK_CHARS): string {
	return JSON.stringify(value)?.slice(0, max) ?? String(value);
}

/** Agent name rule of herdr: `^[a-z][a-z0-9_-]{0,31}$`, unique among live agents. */
export const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const AGENT_NAME_MAX_LEN = 32;

/** Pane ids look like `w5Q:p2`; agent names never contain `:` (`^[a-z][a-z0-9_-]{0,31}$`). */
export function looksLikePaneId(target: string): boolean {
	return /^[A-Za-z0-9_]+:[A-Za-z0-9_]+$/.test(target);
}
