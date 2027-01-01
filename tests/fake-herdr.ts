/**
 * Fake herdr server for tests: a unix socket that speaks the real wire protocol
 * (one JSON line per connection, `{id, method, params}` in → `{id, result}` or
 * `{id, error:{code, message}}` out, herdr v0.9.5 / protocol 22) with scripted
 * answers, and records every request it receives.
 *
 * It also models what a launch touches: topology creation/closing and
 * `agent.start` / `agent.prompt`. The fake keeps the snapshot authoritative: a status
 * change IS a snapshot update. `events.subscribe` is not implemented — nothing in the
 * extension opens a subscription connection (#65); the request would be answered as an
 * unknown method.
 *
 * #38 adds the native worktree: `worktree.create` opens a workspace of its own
 * (like `workspace.create` plus the `worktree` info, the pane's cwd = the
 * checkout path) and `worktree.remove` closes it (`worktree_removed`, never
 * touching the branch). With `worktreesOnDisk` both run REAL git (`worktree add
 * -b` / `worktree remove`), so the conservative cleanup can be tested against
 * temporary repositories: a dirty checkout refuses the removal with
 * `dirty_worktree_requires_force`, exactly like the live server (verified).
 * `scriptSetup` models a setup command typed into a pane: once its line is sent,
 * the pane "prints" the given sentinel line and `pane.read` serves it with the
 * pane's recent output (the extension matches the clean lines itself, NUT-57;
 * `pane.wait_for_output` has no route here: nothing calls it).
 *
 * Tests NEVER talk to a real herdr.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	EXPECTED_PROTOCOL,
	isRecord,
	type AgentInfo,
	type AgentStatus,
	type PaneInfo,
	type SessionSnapshot,
	type TabInfo,
	type WorkspaceInfo,
} from "../src/herdr-types.ts";

/** What a subscription connection asked for (the fake's push model; unreachable since #65 — nothing opens a subscription). */
type Subscription = { type: string; pane_id?: string };

export interface FakeRequest {
	id: string;
	method: string;
	params: Record<string, unknown>;
}

export type FakeReply = { result: unknown } | { error: { code: string; message: string } };

/** Scripted answer for one method. */
export type FakeHandler = (req: FakeRequest) => FakeReply | Promise<FakeReply>;

/** Low-level responder for cases the JSON-line contract cannot express (garbage, silence, reset). */
export type FakeResponder = (req: FakeRequest, sock: Socket, raw: string) => void;

export interface FakeFailure {
	code: string;
	message: string;
}

/** Kinds that the real server only accepts per pane (schema: `pane_id` required): what `push` matches a per-pane subscription against. */
export const PER_PANE_EVENT_KINDS = new Set(["pane.agent_status_changed", "pane.output_matched", "pane.scroll_changed"]);

export const GLOBAL_EVENT_KINDS = [
	"pane.created",
	"pane.closed",
	"pane.exited",
	"tab.created",
	"tab.closed",
	"workspace.created",
	"workspace.closed",
	"worktree.removed",
] as const;

/** The error the live server answers to `agent.start` under a name a live agent carries (NUT-246). */
const NAME_TAKEN = "agent_name_taken";

export interface FakeHerdr {
	readonly socketPath: string;
	/** Every request received, in order (subscriptions included). */
	readonly requests: FakeRequest[];
	/** Subscription connections currently open, with what each one subscribed to. */
	readonly subscriptions: Subscription[][];
	/** Script (or replace) the handler of one method. */
	on(method: string, handler: FakeHandler): void;
	/** Replace the whole responder — bypasses the JSON-line contract. */
	setResponder(responder: FakeResponder): void;
	/** Swap the snapshot served by `session.snapshot`. */
	setSnapshot(snapshot: SessionSnapshot): void;
	/** The snapshot served right now (the live object: a test may change an agent's state in place). */
	snapshot(): SessionSnapshot;
	/** Swap the texts served by `agent.read` / `pane.read` (keyed by target / pane_id). */
	setReads(reads: Record<string, string>): void;
	/** The texts served right now by `agent.read` / `pane.read` (to extend them without losing the defaults). */
	reads(): Record<string, string>;
	/** Runs after every reply of `method` (e.g. to script what a pane that was just created "prints"). */
	/** `hook` may return a different reply; one that throws is answered as `fake_hook_failed` instead of leaving the request unanswered. */
	after(method: string, hook: (req: FakeRequest, reply: Record<string, unknown>) => Record<string, unknown> | void): void;
	/** The next call of `method` answers this error, then the default behavior resumes. */
	failOnce(method: string, failure: FakeFailure): void;
	/** The next call of `method` answers this RESULT (a scripted state herdr would report), then the default behavior resumes. */
	answerOnce(method: string, reply: { result: unknown }): void;
	/** `agent.read` / `pane.read` of that target/pane answers this error until cleared with `undefined`. */
	setReadFailure(target: string, failure: FakeFailure | undefined): void;
	/** Changes an agent's status in the snapshot AND pushes `pane_agent_status_changed` (what herdr does). */
	setStatus(paneId: string, status: AgentStatus): void;
	/** The pane vanished without a `pane.close` request (closed by hand, herdr cleaned it up). */
	removePane(paneId: string): void;
	/** The pane stays but its agent is gone (pi exited, shell left behind). */
	removeAgent(paneId: string): void;
	/** NUT-64: the pane moves to a new tab of `workspaceId`, as `pane.move` with a `new_tab` destination does it (herdr 0.9.5, verified live): renumbered when it crosses workspaces (the id stays inside one), its agent and its output with it, the tab it left closed when it was its last pane. Answers the pane's id now. */
	movePane(paneId: string, workspaceId: string): string;
	/** pi's editor of that pane (#40, verified live): the text an `esc` left unsent after aborting the turn, until an `enter` submits it. */
	editorText(paneId: string): string | undefined;
	/** The texts that started a turn in that pane (#40): a prompt to an idle|done agent, or the `enter` that submitted the editor's text. */
	turnsOf(paneId: string): string[];
	/** NUT-246: from then on, a prompt to the agent in `paneId` (idle, done, unknown) makes it working until `setStatus` settles it. */
	worksOnPrompt(paneId: string): void;
	/** Pushes a raw `{event, data}` line: to the connections subscribed to that (underscored) kind, or to every connection (`to: "all"`, e.g. `events_lost`). */
	emitEvent(event: string, data: Record<string, unknown>, opts?: { to: "subscribers" | "all" }): void;
	/** Kills every open subscription connection (herdr restarted, socket dropped). */
	dropSubscriptions(): void;
	/**
	 * Like the live socket: `agent.start` answers at once with the launch pending (unknown, not
	 * promptable). The launch clears at the first `agent.get` after `readyAfterMs` (never, when
	 * omitted) or at the first status report (`setStatus`).
	 */
	holdLaunch(opts?: { readyAfterMs?: number }): void;
	/** Documented `events_lost`: an error reply with the subscription's id, then the connection closes. */
	loseEvents(): void;
	/**
	 * Models a setup command typed into `paneId` (#38): from now on, every `pane.send_input` into that pane makes it
	 * "print" `result`'s sentinel line (`OK` / `FAIL`), appended to what it already shows; `never` prints nothing
	 * (the wait runs into its timeout). The output before the sentinel is `output` (default: nothing).
	 */
	scriptSetup(paneId: string, result: "OK" | "FAIL" | "never", output?: string): void;
	/** The worktree the fake created for a workspace: its checkout path, branch and repo root (on-disk mode or not). */
	worktreeOf(workspaceId: string): { path: string; branch: string; repoRoot: string } | undefined;
	/** NUT-151 (D2): the next `worktree.create` opens the repository's workspace (as the live server does for a repo it did not know, `repoWorkspace: true`) and then answers this error — the worktree's own is never opened. */
	failWorktreeCreate(code: string, message: string): void;
	close(): Promise<void>;
}

export interface FakeHerdrOptions {
	protocol?: number;
	version?: string;
	snapshot?: SessionSnapshot;
	reads?: Record<string, string>;
	/** `worktree.create` / `worktree.remove` run real git on the paths they are given (default: the snapshot only). */
	worktreesOnDisk?: boolean;
	/** NUT-151: like the live server on a repository it did not know, `worktree.create` opens a workspace for the repository first (label = repo name, one bare pane at its root) — the id is in no reply. */
	repoWorkspace?: boolean;
}

/**
 * NUT-237: a child's argv as the fake recorded it, without the session flag every pi launch begins with (`--session-id <id>` on a
 * launch, `--session <id>` on a revive) — the tests that pin the flags of a role wrap their argv with it; the session flag
 * itself is pinned once, in revive.test.ts.
 */
export function withoutSession(args: readonly string[]): string[] {
	const at = args.findIndex((a) => a === "--session-id" || a === "--session");
	return at < 0 ? [...args] : [...args.slice(0, at), ...args.slice(at + 2)];
}

/** Sample snapshot: two workspaces, three panes with agents (one unnamed), one bare pane. */
export function sampleSnapshot(): SessionSnapshot {
	return {
		version: "0.9.5",
		protocol: EXPECTED_PROTOCOL,
		focused_workspace_id: "w1",
		focused_tab_id: "w1:t1",
		focused_pane_id: "w1:p1",
		workspaces: [
			{ workspace_id: "w1", number: 1, label: "pi-herdr", focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w1:t1", agent_status: "working" },
			{ workspace_id: "w2", number: 2, label: "nyx", focused: false, pane_count: 2, tab_count: 1, active_tab_id: "w2:t1", agent_status: "idle" },
		],
		tabs: [
			{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 2, agent_status: "working" },
			{ tab_id: "w2:t1", workspace_id: "w2", number: 1, label: "nyx", focused: false, pane_count: 2, agent_status: "idle" },
		],
		panes: [
			pane("w1:p1", "w1", "w1:t1", "/home/kx/dev/pi-herdr", "pi", "working", true),
			pane("w1:p2", "w1", "w1:t1", "/home/kx/dev/pi-herdr", null, "unknown", false),
			pane("w2:p1", "w2", "w2:t1", "/home/kx/dev/nyx", "pi", "idle", false),
			pane("w2:p2", "w2", "w2:t1", "/home/kx/dev/nyx", "claude", "done", false),
		],
		layouts: [],
		agents: [
			agent("alpha", "pi", "w1:p1", "w1", "w1:t1", "/home/kx/dev/pi-herdr", "working", "ticket #33"),
			agent("beta", "pi", "w2:p1", "w2", "w2:t1", "/home/kx/dev/nyx", "idle", null),
			agent(null, "claude", "w2:p2", "w2", "w2:t1", "/home/kx/dev/nyx", "done", null),
		],
	};
}

function pane(
	pane_id: string,
	workspace_id: string,
	tab_id: string,
	cwd: string | null,
	agentKind: string | null,
	agent_status: AgentStatus,
	focused: boolean,
): PaneInfo {
	const title = agentKind ? `${agentKind} - ${cwd?.split("/").pop() ?? ""}` : null;
	return {
		pane_id,
		terminal_id: `term_${pane_id}`,
		workspace_id,
		tab_id,
		focused,
		cwd,
		agent: agentKind,
		terminal_title: title,
		terminal_title_stripped: title,
		agent_status,
		revision: 3,
	};
}

function agent(
	name: string | null,
	kind: string,
	pane_id: string,
	workspace_id: string,
	tab_id: string,
	cwd: string | null,
	agent_status: AgentStatus,
	title: string | null,
): AgentInfo {
	const info: AgentInfo = {
		terminal_id: `term_${pane_id}`,
		terminal_title_stripped: `${kind} - ${cwd?.split("/").pop() ?? ""}`,
		agent: kind,
		agent_status,
		workspace_id,
		tab_id,
		pane_id,
		focused: false,
		state_change_seq: 12,
		cwd,
		revision: 3,
	};
	if (name !== null) info.name = name;
	if (title !== null) info.title = title;
	return info;
}

/** Raw `agent.read` / `pane.read` output as herdr returns it: pi TUI chrome around real text. */
export const CHROME_READ = [
	" todo listo",
	" 186 passed",
	` ${"─".repeat(80)}`,
	" ~/dev/pi-herdr (main)",
	" ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •",
	" high",
].join("\n");

/** What a fresh pi pane looks like once a dispatch's task ran there. */
export const TASK_OUTPUT = " OK\n" + ` ${"─".repeat(80)}` + "\n ~/dev/pi-herdr (main)\n ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •";

interface Subscriber {
	sock: Socket;
	subscriptions: Subscription[];
}

export async function startFakeHerdr(opts: FakeHerdrOptions = {}): Promise<FakeHerdr> {
	const dir = mkdtempSync(join(tmpdir(), "fake-herdr-"));
	const socketPath = join(dir, "herdr.sock");
	const protocol = opts.protocol ?? EXPECTED_PROTOCOL;
	const version = opts.version ?? "0.9.5";
	const state = {
		holdLaunch: false,
		launchReadyAfterMs: undefined as number | undefined,
		launchPendingSince: 0,
		snapshot: opts.snapshot ?? sampleSnapshot(),
		reads: opts.reads ?? defaultReads(),
		readFailures: new Map<string, FakeFailure>(),
		failOnce: new Map<string, FakeFailure>(),
		/** Scripted results: one call of that method answers this, then the default resumes. */
		answerOnce: new Map<string, { result: unknown }>(),
		/** workspace_id → the worktree it was opened for. */
		worktrees: new Map<string, { path: string; branch: string; repoRoot: string }>(),
		/** NUT-151: the failure the next `worktree.create` answers after opening the repository's workspace. */
		createFailures: [] as FakeFailure[],
	};
	const requests: FakeRequest[] = [];
	const scriptedSetups = new Map<string, { sentinel: string | undefined; output: string }>();
	const subscribers = new Set<Subscriber>();
	const subscriberIds = new Map<Socket, string>();
	const handlers = new Map<string, FakeHandler>(defaultHandlers());
	const afters = new Map<string, (req: FakeRequest, reply: Record<string, unknown>) => Record<string, unknown> | void>();
	let responder: FakeResponder = jsonLineResponder;

	function defaultHandlers(): [string, FakeHandler][] {
		return [
			["ping", () => ({ result: { type: "pong", version, protocol, capabilities: { live_handoff: true } } })],
			["session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: state.snapshot } })],
			[
				"agent.read",
				(req) => {
					const target = String(req.params.target);
					// Like the real server: the target resolves to the agent and `read.pane_id` is ITS pane.
					const found = state.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
					if (!found) return { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
					const failure = state.readFailures.get(found.pane_id) ?? state.readFailures.get(target);
					if (failure) return { error: failure };
					return { result: readResult(found.pane_id, state.reads[found.pane_id] ?? state.reads[target] ?? "", req.params) };
				},
			],
			[
				"pane.read",
				(req) => {
					const paneId = String(req.params.pane_id);
					if (!state.snapshot.panes.some((p) => p.pane_id === paneId)) {
						return { error: { code: "pane_not_found", message: `pane ${paneId} not found` } };
					}
					const failure = state.readFailures.get(paneId);
					if (failure) return { error: failure };
					return { result: readResult(paneId, state.reads[paneId] ?? "", req.params) };
				},
			],
			["agent.list", () => ({ result: { type: "agent_list", agents: state.snapshot.agents } })],
			[
				"agent.get",
				(req) => {
					const target = String(req.params.target);
					const found = state.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
					if (!found) return { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
					if (found.launch_pending && state.launchReadyAfterMs !== undefined && Date.now() - state.launchPendingSince >= state.launchReadyAfterMs) clearLaunch(found);
					return { result: { type: "agent_info", agent: found } };
				},
			],
			[
				"agent.explain",
				(req) => {
					const target = String(req.params.target);
					const found = state.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
					if (!found) return { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
					return {
						result: {
							type: "agent_explain",
							explain: true,
							pane_id: found.pane_id,
							name: found.name ?? null,
							agent: found.agent ?? null,
							agent_status: found.agent_status,
							launch_pending: found.launch_pending === true,
							interactive_ready: found.interactive_ready === true,
						},
					};
				},
			],
			["tab.create", (req) => createTab(req.params)],
			["pane.split", (req) => splitPane(req.params)],
			["workspace.create", (req) => createWorkspace(req.params)],
			["worktree.create", (req) => createWorktree(req.params)],
			["worktree.remove", (req) => removeWorktree(String(req.params.workspace_id), req.params.force === true)],
			["tab.close", (req) => closeTab(String(req.params.tab_id))],
			["pane.close", (req) => closePane(String(req.params.pane_id))],
			["workspace.close", (req) => closeWorkspace(String(req.params.workspace_id))],
			["agent.start", (req) => startAgent(req.params)],
			["agent.prompt", (req) => promptAgent(req.params)],
			["agent.wait", (req) => waitAgent(req)],
			["pane.send_text", (req) => (paneExists(req.params.pane_id) ? ok({ pane_id: req.params.pane_id, text: req.params.text }) : paneNotFound(req.params.pane_id))],
			["pane.send_keys", (req) => sendKeys("pane", req)],
			["pane.send_input", (req) => sendKeys("pane", { ...req, params: { ...req.params, keys: req.params.keys ?? [] } })],
			["agent.send_keys", (req) => sendKeys("agent", req)],
		];
	}

	// ---- topology (the snapshot is the truth; events are pushed like herdr does) ----

	function nextId(prefix: string, taken: string[]): string {
		let n = 1;
		while (taken.includes(`${prefix}${n}`)) n++;
		return `${prefix}${n}`;
	}

	function createTab(params: Record<string, unknown>): FakeReply {
		const workspaceId = String(params.workspace_id ?? state.snapshot.focused_workspace_id);
		const ws = state.snapshot.workspaces.find((w) => w.workspace_id === workspaceId);
		if (!ws) return { error: { code: "workspace_not_found", message: `workspace ${workspaceId} not found` } };
		const tabId = nextId(`${workspaceId}:t`, state.snapshot.tabs.map((t) => t.tab_id));
		const paneId = nextId(`${workspaceId}:p`, state.snapshot.panes.map((p) => p.pane_id));
		const tab: TabInfo = { tab_id: tabId, workspace_id: workspaceId, number: state.snapshot.tabs.length + 1, label: String(params.label ?? ""), focused: false, pane_count: 1, agent_status: "idle" };
		const newPane = pane(paneId, workspaceId, tabId, String(params.cwd ?? null), null, "unknown", false);
		newPane.revision = 0;
		state.snapshot.tabs.push(tab);
		state.snapshot.panes.push(newPane);
		ws.tab_count++;
		ws.pane_count++;
		push("tab_created", { type: "tab_created", tab });
		push("pane_created", { type: "pane_created", pane: newPane });
		return { result: { type: "tab_created", tab, root_pane: newPane } };
	}

	function splitPane(params: Record<string, unknown>): FakeReply {
		const target = state.snapshot.panes.find((p) => p.pane_id === String(params.target_pane_id));
		if (!target) return { error: { code: "pane_not_found", message: `pane ${String(params.target_pane_id)} not found` } };
		const paneId = nextId(`${target.workspace_id}:p`, state.snapshot.panes.map((p) => p.pane_id));
		const newPane = pane(paneId, target.workspace_id, target.tab_id, String(params.cwd ?? null), null, "unknown", false);
		newPane.revision = 0;
		state.snapshot.panes.push(newPane);
		const tab = state.snapshot.tabs.find((t) => t.tab_id === target.tab_id);
		if (tab) tab.pane_count++;
		const ws = state.snapshot.workspaces.find((w) => w.workspace_id === target.workspace_id);
		if (ws) ws.pane_count++;
		push("pane_created", { type: "pane_created", pane: newPane });
		return { result: { type: "pane_info", pane: newPane } };
	}

	function openWorkspace(params: Record<string, unknown>): { workspace: WorkspaceInfo; tab: TabInfo; root_pane: PaneInfo } {
		const workspaceId = nextId("w", state.snapshot.workspaces.map((w) => w.workspace_id));
		const tabId = `${workspaceId}:t1`;
		const paneId = `${workspaceId}:p1`;
		const ws: WorkspaceInfo = {
			workspace_id: workspaceId,
			number: state.snapshot.workspaces.length + 1,
			label: String(params.label ?? ""),
			focused: false,
			pane_count: 1,
			tab_count: 1,
			active_tab_id: tabId,
			agent_status: "idle",
		};
		const tab: TabInfo = { tab_id: tabId, workspace_id: workspaceId, number: 1, label: String(params.label ?? ""), focused: false, pane_count: 1, agent_status: "idle" };
		const newPane = pane(paneId, workspaceId, tabId, String(params.cwd ?? null), null, "unknown", false);
		newPane.revision = 0;
		state.snapshot.workspaces.push(ws);
		state.snapshot.tabs.push(tab);
		state.snapshot.panes.push(newPane);
		push("workspace_created", { type: "workspace_created", workspace: ws });
		push("tab_created", { type: "tab_created", tab });
		push("pane_created", { type: "pane_created", pane: newPane });
		return { workspace: ws, tab, root_pane: newPane };
	}

	function createWorkspace(params: Record<string, unknown>): FakeReply {
		return { result: { type: "workspace_created", ...openWorkspace(params) } };
	}

	// ---- native worktree (#38; shapes and error codes verified live against herdr 0.9.5) ----

	/** `git` without a shell: its stderr is herdr's error message when it refuses. */
	function git(args: string[]): { code: number; stdout: string; stderr: string } {
		try {
			return { code: 0, stdout: execFileSync("git", args, { encoding: "utf8" }), stderr: "" };
		} catch (err) {
			return gitFailure(err);
		}
	}

	/** What `execFileSync` throws when git exits non-zero, read through a guard (never a cast): exit status, output, error output — or "1" and nothing. */
	function gitFailure(err: unknown): { code: number; stdout: string; stderr: string } {
		const thrown: object = typeof err === "object" && err !== null ? err : {};
		const code = "status" in thrown && typeof thrown.status === "number" ? thrown.status : 1;
		const stdout = "stdout" in thrown && typeof thrown.stdout === "string" ? thrown.stdout : "";
		const stderr = "stderr" in thrown && typeof thrown.stderr === "string" ? thrown.stderr : "";
		return { code, stdout, stderr };
	}

	function createWorktree(params: Record<string, unknown>): FakeReply {
		const cwd = String(params.cwd ?? "");
		const path = String(params.path ?? "");
		const branch = String(params.branch ?? "");
		const repoRoot = opts.worktreesOnDisk ? git(["-C", cwd, "rev-parse", "--show-toplevel"]).stdout.trim() : cwd;
		const repoName = repoRoot.split("/").filter(Boolean).at(-1) ?? "repo";
		// NUT-151: the repository's workspace comes first (a bare pane at its root, labelled like the repo), and a failed creation leaves it behind.
		if (opts.repoWorkspace) openWorkspace({ cwd: repoRoot, label: repoName });
		const failure = state.createFailures.shift();
		if (failure) return { error: failure };
		if (opts.worktreesOnDisk) {
			const added = git(["-C", cwd, "worktree", "add", "-b", branch, path]);
			if (added.code !== 0) return { error: { code: "worktree_create_failed", message: added.stderr.trim() } };
		}
		const created = openWorkspace({ ...params, cwd: path });
		const { workspace, tab, root_pane } = created;
		const info = { repo_key: `${repoRoot}/.git`, repo_name: repoName, repo_root: repoRoot, checkout_path: path, is_linked_worktree: true };
		workspace.worktree = info;
		state.worktrees.set(workspace.workspace_id, { path, branch, repoRoot });
		push("worktree_created", { type: "worktree_created", workspace_id: workspace.workspace_id });
		return {
			result: {
				type: "worktree_created",
				workspace,
				tab,
				root_pane,
				worktree: { path, branch, is_bare: false, is_detached: false, is_prunable: false, is_linked_worktree: true, open_workspace_id: workspace.workspace_id, label: repoName },
			},
		};
	}

	/** Closes the workspace like the live server does; on disk, git refuses a dirty checkout (never the branch). */
	function removeWorktree(workspaceId: string, force: boolean): FakeReply {
		const wt = state.worktrees.get(workspaceId);
		if (!wt) return { error: { code: "workspace_not_found", message: `workspace ${workspaceId} not found` } };
		if (opts.worktreesOnDisk) {
			const removed = git(["-C", wt.repoRoot, "worktree", "remove", ...(force ? ["--force"] : []), wt.path]);
			if (removed.code !== 0) return { error: { code: "dirty_worktree_requires_force", message: removed.stderr.trim() } };
		}
		const closed = closeWorkspace(workspaceId);
		state.worktrees.delete(workspaceId);
		push("worktree_removed", { type: "worktree_removed", workspace_id: workspaceId });
		return { result: { type: "worktree_removed", workspace_id: workspaceId, path: wt.path, forced: force } };
	}

	function forgetPanes(panes: PaneInfo[]): void {
		for (const p of panes) {
			push("pane_closed", { type: "pane_closed", pane_id: p.pane_id, workspace_id: p.workspace_id });
		}
		const ids = new Set(panes.map((p) => p.pane_id));
		state.snapshot.panes = state.snapshot.panes.filter((p) => !ids.has(p.pane_id));
		state.snapshot.agents = state.snapshot.agents.filter((a) => !ids.has(a.pane_id));
	}

	function closeTab(tabId: string): FakeReply {
		const tab = state.snapshot.tabs.find((t) => t.tab_id === tabId);
		if (!tab) return { error: { code: "tab_not_found", message: `tab ${tabId} not found` } };
		forgetPanes(state.snapshot.panes.filter((p) => p.tab_id === tabId));
		state.snapshot.tabs = state.snapshot.tabs.filter((t) => t.tab_id !== tabId);
		const ws = state.snapshot.workspaces.find((w) => w.workspace_id === tab.workspace_id);
		if (ws) {
			ws.tab_count--;
			ws.pane_count = state.snapshot.panes.filter((p) => p.workspace_id === ws.workspace_id).length;
		}
		push("tab_closed", { type: "tab_closed", tab_id: tabId, workspace_id: tab.workspace_id });
		return { result: { type: "ok" } };
	}

	function closePane(paneId: string): FakeReply {
		const target = state.snapshot.panes.find((p) => p.pane_id === paneId);
		if (!target) return { error: { code: "pane_not_found", message: `pane ${paneId} not found` } };
		forgetPanes([target]);
		// Like the live server (verified on herdr 0.9.5): a tab left empty by the close goes with its pane, and the
		// workspace goes too when that was its only tab — the pane that was not the last one closes alone.
		if (!state.snapshot.panes.some((p) => p.tab_id === target.tab_id)) {
			state.snapshot.tabs = state.snapshot.tabs.filter((t) => t.tab_id !== target.tab_id);
			push("tab_closed", { type: "tab_closed", tab_id: target.tab_id, workspace_id: target.workspace_id });
			if (!state.snapshot.tabs.some((t) => t.workspace_id === target.workspace_id)) {
				state.snapshot.workspaces = state.snapshot.workspaces.filter((w) => w.workspace_id !== target.workspace_id);
				push("workspace_closed", { type: "workspace_closed", workspace_id: target.workspace_id, workspace: null });
				return { result: { type: "ok" } };
			}
		}
		const tab = state.snapshot.tabs.find((t) => t.tab_id === target.tab_id);
		if (tab) tab.pane_count = state.snapshot.panes.filter((p) => p.tab_id === tab.tab_id).length;
		const ws = state.snapshot.workspaces.find((w) => w.workspace_id === target.workspace_id);
		if (ws) ws.pane_count = state.snapshot.panes.filter((p) => p.workspace_id === ws.workspace_id).length;
		return { result: { type: "ok" } };
	}

	function closeWorkspace(workspaceId: string): FakeReply {
		const ws = state.snapshot.workspaces.find((w) => w.workspace_id === workspaceId);
		if (!ws) return { error: { code: "workspace_not_found", message: `workspace ${workspaceId} not found` } };
		const tabs = state.snapshot.tabs.filter((t) => t.workspace_id === workspaceId);
		forgetPanes(state.snapshot.panes.filter((p) => p.workspace_id === workspaceId));
		for (const t of tabs) push("tab_closed", { type: "tab_closed", tab_id: t.tab_id, workspace_id: workspaceId });
		state.snapshot.tabs = state.snapshot.tabs.filter((t) => t.workspace_id !== workspaceId);
		state.snapshot.workspaces = state.snapshot.workspaces.filter((w) => w.workspace_id !== workspaceId);
		push("workspace_closed", { type: "workspace_closed", workspace_id: workspaceId, workspace: null });
		return { result: { type: "ok" } };
	}

	// ---- agents ----

	function startAgent(params: Record<string, unknown>): FakeReply {
		const paneId = String(params.pane_id);
		const target = state.snapshot.panes.find((p) => p.pane_id === paneId);
		if (!target) return { error: { code: "pane_not_found", message: `pane ${paneId} not found` } };
		const name = String(params.name);
		const kind = String(params.kind);
		// NUT-246: like the live server — a start needs a pane at its shell prompt, so a live agent carrying the name refuses it whatever its status
		// and whatever pane it sits in (verified live: status=Done refused); the settled one is not replaced, it gets a new turn instead.
		const holder = state.snapshot.agents.find((a) => a.name === name);
		if (holder) return { error: { code: NAME_TAKEN, message: `agent name ${name} already used; status=${holder.agent_status}` } };
		const args = Array.isArray(params.args) ? params.args.map(String) : [];
		const info = agent(name, kind, paneId, target.workspace_id, target.tab_id, target.cwd ?? null, "idle", null);
		// Default: ready at once. `holdLaunch()` models the live socket answer (launch pending until the agent reports).
		info.interactive_ready = !state.holdLaunch;
		info.launch_pending = state.holdLaunch;
		if (state.holdLaunch) {
			info.agent_status = "unknown";
			state.launchPendingSince = Date.now();
		}
		info.state_change_seq = 0;
		info.completion_seq = null;
		target.agent = kind;
		target.terminal_title = `${kind} - ${target.cwd?.split("/").pop() ?? ""}`;
		target.terminal_title_stripped = target.terminal_title;
		state.snapshot.agents.push(info);
		state.reads[paneId] = TASK_OUTPUT;
		push("pane_agent_detected", { type: "pane_agent_detected", pane_id: paneId, workspace_id: target.workspace_id, agent: kind, final_status: null, released: false });
		pushStatus(info);
		return { result: { type: "agent_started", agent: info, argv: [kind, ...args] } };
	}

	function promptAgent(params: Record<string, unknown>): FakeReply | Promise<FakeReply> {
		const found = state.snapshot.agents.find((a) => a.pane_id === params.target || a.name === params.target);
		if (!found) return { error: { code: "agent_not_found", message: `agent target ${String(params.target)} not found` } };
		if (found.launch_pending) {
			return { error: { code: "agent_not_ready", message: `agent ${found.name ?? found.pane_id} is not an active named agent` } };
		}
		if (found.agent_status === "blocked") {
			return { error: { code: "agent_blocked", message: `agent ${found.name ?? found.pane_id} is blocked (waiting for approval or input); prompt not sent` } };
		}
		const text = String(params.text ?? "");
		// pi 1.12 (verified live, #40): a prompt typed while the agent works is steering inside the turn — the text
		// the `esc` of an interrupt leaves in the editor; typed while idle|done it starts a turn of its own.
		if (found.agent_status === "working") steering.set(found.pane_id, text);
		else {
			turnStarted(found.pane_id, text);
			// NUT-246: a pane told so takes the prompt as a working phase, like a real agent's — its settle comes from `setStatus`, not at once.
			if (turnWorks.has(found.pane_id)) {
				setStatus(found.pane_id, "working");
				found.agent_status = "working";
			}
		}
		// With `wait` (#40) the live server holds the request until the agent reaches one of `until` and
		// answers the agent as it is THEN; the caller's deadline first is the ERROR `timeout`.
		// Unlike `agent.wait`, the wait of a prompt only observes changes AFTER the submission: a receiver
		// already in `until` (idle) does not match at once — the turn it starts does.
		const wait = isRecord(params.wait) ? params.wait : undefined;
		if (!wait) return { result: { type: "agent_prompted", agent: found } };
		return new Promise((resolve) => holdUntil({ until: statusesOf(wait.until), timeoutMs: wait.timeout_ms, reply: prompted }, resolve));
	}

	/** The agent statuses of a wait's `until` (anything else in the list is not a status the server knows). */
	function statusesOf(raw: unknown): AgentStatus[] {
		const known: AgentStatus[] = ["idle", "working", "blocked", "done", "unknown"];
		return Array.isArray(raw) ? known.filter((s) => raw.includes(s)) : [];
	}

	/**
	 * Requests held until an agent reaches one of `until` (`agent.wait`, and `agent.prompt` with a wait):
	 * answered by `pushStatus`, or by their own deadline (ERROR `timeout`). Like the live server, an
	 * agent already in `until` never gets here.
	 */
	const waiters: { until: AgentStatus[]; settle: (reply: FakeReply) => void; reply: (info: AgentInfo) => FakeReply }[] = [];
	/** Deadlines of the held requests: cleared with the server so no test outlives them. */
	const deadlines = new Set<ReturnType<typeof setTimeout>>();
	function holdUntil(wait: { until: AgentStatus[]; timeoutMs: unknown; reply: (info: AgentInfo) => FakeReply }, settle: (reply: FakeReply) => void): void {
		const { until, timeoutMs } = wait;
		const waiter = { until, settle, reply: wait.reply };
		if (typeof timeoutMs === "number") {
			const timer = setTimeout(() => {
				deadlines.delete(timer);
				const at = waiters.indexOf(waiter);
				if (at < 0) return;
				waiters.splice(at, 1);
				settle({ error: { code: "timeout", message: `timed out after ${timeoutMs} ms` } });
			}, timeoutMs);
			deadlines.add(timer);
		}
		waiters.push(waiter);
	}

	/** Like the live server: resolves when the agent is in `until`, otherwise holds the request until it is. */
	function waitAgent(req: FakeRequest): FakeReply | Promise<FakeReply> {
		const until = (Array.isArray(req.params.until) ? req.params.until : ["idle", "done", "blocked"]) as AgentStatus[];
		const found = state.snapshot.agents.find((a) => a.pane_id === req.params.target || a.name === req.params.target);
		if (!found) return Promise.resolve({ error: { code: "agent_not_found", message: `agent target ${String(req.params.target)} not found` } });
		if (until.includes(found.agent_status)) return matched(found);
		return new Promise((resolve) => holdUntil({ until, timeoutMs: req.params.timeout_ms, reply: matched }, resolve));
	}
	/** `agent.prompt` with a wait answers the agent as it is when the wait is over (verified live, #40). */
	function prompted(info: AgentInfo): FakeReply {
		return { result: { type: "agent_prompted", agent: info } };
	}

	function matched(info: AgentInfo): FakeReply {
		return {
			result: {
				type: "wait_matched",
				event: { event: "pane_agent_status_changed", data: { type: "pane_agent_status_changed", pane_id: info.pane_id, workspace_id: info.workspace_id, agent_status: info.agent_status } },
			},
		};
	}

	function clearLaunch(info: AgentInfo): void {
		info.launch_pending = false;
		info.interactive_ready = true;
		info.agent_status = "idle";
		const target = state.snapshot.panes.find((p) => p.pane_id === info.pane_id);
		if (target) target.agent_status = "idle";
	}

	function pushStatus(info: AgentInfo): void {
		const ready = waiters.filter((w) => w.until.includes(info.agent_status));
		for (const w of ready) waiters.splice(waiters.indexOf(w), 1);
		for (const w of ready) w.settle(w.reply(info));
		push("pane_agent_status_changed", {
			type: "pane_agent_status_changed",
			pane_id: info.pane_id,
			workspace_id: info.workspace_id,
			agent_status: info.agent_status,
			agent: info.agent ?? null,
			display_agent: info.display_agent ?? null,
			state_labels: info.state_labels ?? {},
			title: info.title ?? null,
		});
	}

	/** Steering text typed into a working agent and not yet aborted: what an `esc` leaves in its editor. */
	const steering = new Map<string, string>();
	/** pi's editor per pane: what the `esc` left unsent, until an `enter` submits it. */
	const editor = new Map<string, string>();
	const turns = new Map<string, string[]>();
	/** The panes whose prompt starts a working phase (NUT-246): `worksOnPrompt()`. */
	const turnWorks = new Set<string>();

	function turnStarted(paneId: string, text: string): void {
		turns.set(paneId, [...(turns.get(paneId) ?? []), text]);
	}

	function setStatus(paneId: string, status: AgentStatus): void {
		const info = state.snapshot.agents.find((a) => a.pane_id === paneId);
		const target = state.snapshot.panes.find((p) => p.pane_id === paneId);
		if (!info || !target) throw new Error(`fake-herdr: no agent in ${paneId} to set status`);
		info.agent_status = status;
		target.agent_status = status;
		info.launch_pending = false;
		info.interactive_ready = true;
		info.state_change_seq = (info.state_change_seq ?? 0) + 1;
		if ((status === "idle" || status === "done") && info.completion_seq == null) info.completion_seq = info.state_change_seq;
		pushStatus(info);
	}

	// ---- keys and output wait (#37; grammar and codes verified live against herdr 0.9.5) ----

	/** Text typed into a pane (`pane.send_text`) and not yet submitted with Enter: the line a `pane.send_keys` submits. */
	const typedLines = new Map<string, string>();

	/**
	 * A scripted setup (#38): the line typed into the pane (send_text + send_keys enter, or send_input) makes it
	 * "print" its output and its sentinel line afterwards. Reads the pane as a terminal would show it: the line
	 * after a `❯ ` prompt, then what the command printed, then the prompt again.
	 */
	function typedIntoPane(req: FakeRequest): void {
		const paneId = String(req.params.pane_id ?? "");
		if (req.method === "pane.send_text") {
			typedLines.set(paneId, `${typedLines.get(paneId) ?? ""}${String(req.params.text ?? "")}`);
			return;
		}
		const keys = Array.isArray(req.params.keys) ? req.params.keys.map(String) : [];
		const submitted = keys.includes("enter") || keys.includes("return");
		if (!submitted) return;
		const typed = String(req.params.text ?? typedLines.get(paneId) ?? "").trim();
		typedLines.delete(paneId);
		const scripted = scriptedSetups.get(paneId);
		if (!scripted) return;
		const shown = (state.reads[paneId] ?? "").replace(/\n$/, "");
		const output = [...scripted.output.split("\n"), ...(scripted.sentinel ? [scripted.sentinel] : [])].filter((line) => line !== "");
		state.reads[paneId] = `${shown}\n❯ ${typed}\n${output.join("\n")}\n❯`;
	}

	const NAMED_KEYS = new Set(["enter", "return", "escape", "esc", "tab", "backspace", "bs", "space", "up", "down", "left", "right", "minus", "plus", "comma", "period", "semicolon", "slash", "backslash", "quote"]);
	const MODIFIERS = new Set(["ctrl", "control", "shift", "alt", "super", "meta", "cmd"]);
	const isFKey = (k: string) => /^f\d{1,3}$/.test(k);
	const isChar = (k: string) => [...k].length === 1 && !/\s/.test(k);

	/** What herdr accepts as one key: a name, a function key, `C-c`, one character, or `mod+…+base` (`ctrl+c` yes, `ctrl-c` no). */
	function validKey(key: unknown): boolean {
		if (typeof key !== "string") return false;
		const k = key.toLowerCase();
		if (k === "c-c" || isChar(k) || NAMED_KEYS.has(k) || isFKey(k)) return true;
		const at = k.lastIndexOf("+");
		if (at <= 0) return false;
		const base = k.slice(at + 1);
		const mods = k.slice(0, at).split("+");
		const baseOk = base === "," ? false : isChar(base) || NAMED_KEYS.has(base) || isFKey(base);
		return mods.every((m) => MODIFIERS.has(m)) && baseOk;
	}

	const ok = (extra: Record<string, unknown>) => ({ result: { type: "ok", ...extra } });
	const invalidKey = (key: unknown) => ({ error: { code: "invalid_key", message: `unsupported key ${String(key)}` } });
	const paneNotFound = (paneId: unknown) => ({ error: { code: "pane_not_found", message: `pane ${String(paneId)} not found` } });
	const paneExists = (paneId: unknown) => state.snapshot.panes.some((p) => p.pane_id === paneId);

	function sendKeys(kind: "pane" | "agent", req: FakeRequest): FakeReply {
		const keys = req.params.keys;
		if (kind === "pane" && !paneExists(req.params.pane_id)) return paneNotFound(req.params.pane_id);
		if (kind === "agent") {
			const target = String(req.params.target);
			const agent = state.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
			if (!agent) return { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
			if (Array.isArray(keys) && keys.every((k) => typeof k === "string")) {
				const names = keys.map((k) => String(k).toLowerCase());
				// pi 1.12's editor (verified live, #40): the `esc` that aborts the turn leaves the steering text typed
				// before it in the editor unsent (and clears an editor that had nothing of ours); an `enter` submits it as a new turn.
				if (names.includes("esc") || names.includes("escape")) {
					const left = steering.get(agent.pane_id);
					steering.delete(agent.pane_id);
					if (left !== undefined) editor.set(agent.pane_id, left);
					else editor.delete(agent.pane_id);
				}
				if (names.includes("enter") || names.includes("return")) {
					const typed = editor.get(agent.pane_id);
					editor.delete(agent.pane_id);
					if (typed !== undefined) turnStarted(agent.pane_id, typed);
				}
			}
		}
		if (!Array.isArray(keys)) return { error: { code: "invalid_request", message: `invalid request: invalid type: ${JSON.stringify(keys)}, expected a sequence` } };
		const bad = keys.find((k) => !validKey(k));
		return bad === undefined ? ok({}) : invalidKey(bad);
	}

	// ---- subscriptions ----

	/** `tab_closed` → `tab.closed`: the subscription names are dotted, the pushed kinds underscored. */
	function dotted(event: string): string {
		return event.replace("_", ".");
	}

	function push(event: string, data: Record<string, unknown>): void {
		const type = dotted(event);
		for (const sub of subscribers) {
			const wants = sub.subscriptions.some((s) => s.type === type && (s.pane_id === undefined || s.pane_id === data.pane_id));
			if (wants) sub.sock.write(`${JSON.stringify({ data, event })}\n`);
		}
	}

	function broadcast(event: string, data: Record<string, unknown>): void {
		for (const sub of subscribers) sub.sock.write(`${JSON.stringify({ data, event })}\n`);
	}

	function readResult(paneId: string, text: string, params: Record<string, unknown>) {
		return {
			type: "pane_read",
			read: {
				pane_id: paneId,
				workspace_id: paneId.split(":")[0],
				tab_id: `${paneId.split(":")[0]}:t1`,
				source: params.source ?? "recent_unwrapped",
				format: "text",
				text,
				revision: 3,
				truncated: typeof params.lines === "number" && text.split("\n").length > params.lines,
			},
		};
	}

	function jsonLineResponder(req: FakeRequest, sock: Socket) {
		const handler = handlers.get(req.method);
		if (!handler) {
			sock.end(`${JSON.stringify({ id: req.id, error: { code: "invalid_request", message: `unknown method \`${req.method}\`` } })}\n`);
			return;
		}
		const once = state.failOnce.get(req.method);
		if (once) {
			state.failOnce.delete(req.method);
			sock.end(`${JSON.stringify({ id: req.id, error: once })}\n`);
			return;
		}
		const scripted = state.answerOnce.get(req.method);
		if (scripted) {
			state.answerOnce.delete(req.method);
			void Promise.resolve(scripted).then((reply) => sock.end(`${JSON.stringify({ id: req.id, ...after(req, reply) })}\n`));
			return;
		}
		void Promise.resolve(handler(req)).then((reply) => {
			typedIntoPane(req);
			sock.end(`${JSON.stringify({ id: req.id, ...after(req, reply) })}\n`);
		});
	}

	/**
	 * The `after(method)` hook of a test may rewrite the reply. A throwing hook is answered as an error
	 * instead of becoming an unhandled rejection that leaves the request without a reply (the test hangs
	 * until its timeout, with nothing to point at).
	 */
	function after(req: FakeRequest, reply: Record<string, unknown>): Record<string, unknown> {
		const hook = afters.get(req.method);
		if (!hook) return reply;
		try {
			return hook(req, reply) ?? reply;
		} catch (err) {
			return { error: { code: "fake_hook_failed", message: `${req.method}: ${err instanceof Error ? err.message : String(err)}` } };
		}
	}

	/** Every accepted socket, from the moment it is accepted — `close()` must not wait on any of them. */
	const sockets = new Set<Socket>();

	const server: Server = createServer((sock: Socket) => {
		// Tracked at once: a subscription socket whose handshake is still in flight is not yet a
		// subscriber, and left open it would keep `server.close` waiting forever (a test that ends
		// while the extension resubscribes hits exactly that).
		sockets.add(sock);
		sock.on("close", () => sockets.delete(sock));
		let buf = "";
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			const raw = buf.slice(0, nl);
			buf = "";
			let req: FakeRequest;
			try {
				req = JSON.parse(raw) as FakeRequest;
			} catch {
				requests.push({ id: "", method: "", params: {} });
				sock.end(`${JSON.stringify({ id: "", error: { code: "invalid_request", message: `invalid JSON: ${raw.slice(0, 80)}` } })}\n`);
				return;
			}
			requests.push(req);
			responder(req, sock, raw);
		});
		sock.on("error", () => {});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});

	return {
		socketPath,
		requests,
		get subscriptions() {
			return [...subscribers].map((s) => s.subscriptions);
		},
		on: (method, handler) => void handlers.set(method, handler),
		setResponder: (r) => void (responder = r),
		setSnapshot: (snapshot) => void (state.snapshot = snapshot),
		snapshot: () => state.snapshot,
		setReads: (reads) => void (state.reads = reads),
		reads: () => state.reads,
		after: (method, hook) => void afters.set(method, hook),
		failOnce: (method, failure) => void state.failOnce.set(method, failure),
		answerOnce: (method, reply) => void state.answerOnce.set(method, reply),
		setReadFailure: (target, failure) => void (failure ? state.readFailures.set(target, failure) : state.readFailures.delete(target)),
		setStatus,
		removePane: (paneId) => {
			const target = state.snapshot.panes.find((p) => p.pane_id === paneId);
			if (target) forgetPanes([target]);
		},
		// NUT-64: a cross-workspace move as herdr does it — the pane id is per workspace, so the pane is renumbered; the agent, the output and the counts follow; the source tab goes when nothing is left in it.
		movePane: (paneId, workspaceId) => {
			const target = state.snapshot.panes.find((p) => p.pane_id === paneId)!;
			const source = state.snapshot.tabs.find((t) => t.tab_id === target.tab_id)!;
			const from = state.snapshot.workspaces.find((w) => w.workspace_id === target.workspace_id)!;
			const to = state.snapshot.workspaces.find((w) => w.workspace_id === workspaceId)!;
			const tabId = nextId(`${workspaceId}:t`, state.snapshot.tabs.map((t) => t.tab_id));
			// Herdr numbers panes per workspace: the id stays inside one, across it the pane is renumbered.
			const newPaneId = workspaceId === target.workspace_id ? paneId : nextId(`${workspaceId}:p`, state.snapshot.panes.map((p) => p.pane_id));
			const newIds = { pane_id: newPaneId, tab_id: tabId, workspace_id: workspaceId, terminal_id: `term_${newPaneId}` };
			Object.assign(target, newIds);
			const agent = state.snapshot.agents.find((a) => a.pane_id === paneId);
			if (agent) Object.assign(agent, newIds);
			if (newPaneId !== paneId) {
				state.reads[newPaneId] = state.reads[paneId] ?? "";
				delete state.reads[paneId];
			}
			state.snapshot.tabs.push({ tab_id: tabId, workspace_id: workspaceId, number: state.snapshot.tabs.length + 1, label: "", focused: false, pane_count: 1, agent_status: target.agent_status });
			to.tab_count++;
			to.pane_count++;
			from.pane_count--;
			source.pane_count--;
			if (source.pane_count === 0) state.snapshot.tabs = state.snapshot.tabs.filter((t) => t !== source);
			return newPaneId;
		},
		removeAgent: (paneId) => {
			state.snapshot.agents = state.snapshot.agents.filter((a) => a.pane_id !== paneId);
			const target = state.snapshot.panes.find((p) => p.pane_id === paneId);
			if (target) {
				target.agent = null;
				target.agent_status = "idle";
			}
			push("pane_exited", { type: "pane_exited", pane_id: paneId, workspace_id: target?.workspace_id ?? "" });
		},
		emitEvent: (event, data, opts) => (opts?.to === "all" ? broadcast(event, data) : push(event, data)),
		dropSubscriptions: () => {
			for (const s of subscribers) s.sock.destroy();
			subscribers.clear();
		},
		holdLaunch: (opts) => {
			state.holdLaunch = true;
			state.launchReadyAfterMs = opts?.readyAfterMs;
		},
		loseEvents: () => {
			for (const sub of subscribers) {
				sub.sock.write(`${JSON.stringify({ id: subscriberIds.get(sub.sock), error: { code: "events_lost", message: "subscriber fell behind the retained event history" } })}\n`);
				sub.sock.destroy();
			}
			subscribers.clear();
		},
		scriptSetup: (paneId, result, output = "") => {
			scriptedSetups.set(paneId, { sentinel: result === "never" ? undefined : `__HERDR_SETUP_${result}__`, output });
		},
		worktreeOf: (workspaceId) => state.worktrees.get(workspaceId),
		failWorktreeCreate: (code, message) => void state.createFailures.push({ code, message }),
		editorText: (paneId) => editor.get(paneId),
		turnsOf: (paneId) => [...(turns.get(paneId) ?? [])],
		worksOnPrompt: (paneId) => void turnWorks.add(paneId),
		close: () =>
			new Promise<void>((resolve) => {
				for (const timer of deadlines) clearTimeout(timer);
				deadlines.clear();
				waiters.length = 0;
				for (const s of subscribers) s.sock.destroy();
				for (const sock of sockets) sock.destroy();
				server.close(() => {
					rmSync(dir, { recursive: true, force: true });
					resolve();
				});
			}),
	};
}

function defaultReads(): Record<string, string> {
	return {
		alpha: CHROME_READ,
		"w1:p1": CHROME_READ,
		beta: " listo\n sin warnings",
		"w2:p1": " listo\n sin warnings",
		"w2:p2": " done",
		"w1:p2": " $ ls\n file-a\n file-b",
	};
}
