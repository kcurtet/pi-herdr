/**
 * Fake herdr server for tests: a unix socket that speaks the real wire protocol
 * (one JSON line per connection, `{id, method, params}` in → `{id, result}` or
 * `{id, error:{code, message}}` out, herdr v0.9.5 / protocol 22) with scripted
 * answers, and records every request it receives.
 *
 * Grows with the next tickets (subscriptions, dispatch, …). Tests NEVER talk to
 * a real herdr.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXPECTED_PROTOCOL, type AgentInfo, type AgentStatus, type PaneInfo, type SessionSnapshot } from "../src/herdr-types.ts";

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

export interface FakeHerdr {
	readonly socketPath: string;
	/** Every request received, in order. */
	readonly requests: FakeRequest[];
	/** Script (or replace) the handler of one method. */
	on(method: string, handler: FakeHandler): void;
	/** Replace the whole responder — bypasses the JSON-line contract. */
	setResponder(responder: FakeResponder): void;
	/** Swap the snapshot served by `session.snapshot`. */
	setSnapshot(snapshot: SessionSnapshot): void;
	/** Swap the texts served by `agent.read` / `pane.read` (keyed by target / pane_id). */
	setReads(reads: Record<string, string>): void;
	close(): Promise<void>;
}

export interface FakeHerdrOptions {
	protocol?: number;
	version?: string;
	snapshot?: SessionSnapshot;
	reads?: Record<string, string>;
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
			pane("w1:p2", "w1", "w1:t1", "/home/kx/dev/pi-herdr", null, "idle", false),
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

export async function startFakeHerdr(opts: FakeHerdrOptions = {}): Promise<FakeHerdr> {
	const dir = mkdtempSync(join(tmpdir(), "fake-herdr-"));
	const socketPath = join(dir, "herdr.sock");
	const protocol = opts.protocol ?? EXPECTED_PROTOCOL;
	const version = opts.version ?? "0.9.5";
	const state = { snapshot: opts.snapshot ?? sampleSnapshot(), reads: opts.reads ?? defaultReads() };
	const requests: FakeRequest[] = [];
	const handlers = new Map<string, FakeHandler>(defaultHandlers(state));
	let responder: FakeResponder = jsonLineResponder;

	function defaultHandlers(s: typeof state): [string, FakeHandler][] {
		return [
			["ping", () => ({ result: { type: "pong", version, protocol, capabilities: { live_handoff: true } } })],
			["session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: s.snapshot } })],
			[
				"agent.read",
				(req) => {
					const target = String(req.params.target);
					// Like the real server: the target resolves to the agent and `read.pane_id` is ITS pane.
					const found = s.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
					if (!found) return { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
					return { result: readResult(found.pane_id, s.reads[found.pane_id] ?? s.reads[target] ?? "", req.params) };
				},
			],
			[
				"pane.read",
				(req) => {
					const paneId = String(req.params.pane_id);
					if (!s.snapshot.panes.some((p) => p.pane_id === paneId)) {
						return { error: { code: "pane_not_found", message: `pane ${paneId} not found` } };
					}
					return { result: readResult(paneId, s.reads[paneId] ?? "", req.params) };
				},
			],
			["agent.list", () => ({ result: { type: "agent_list", agents: s.snapshot.agents } })],
			[
				"agent.get",
				(req) => {
					const target = String(req.params.target);
					const found = s.snapshot.agents.find((a) => a.pane_id === target || a.name === target);
					return found
						? { result: { type: "agent_info", agent: found } }
						: { error: { code: "agent_not_found", message: `agent target ${target} not found` } };
				},
			],
		];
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
		void Promise.resolve(handler(req)).then((reply) => sock.end(`${JSON.stringify({ id: req.id, ...reply })}\n`));
	}

	const server: Server = createServer((sock: Socket) => {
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
		on: (method, handler) => void handlers.set(method, handler),
		setResponder: (r) => void (responder = r),
		setSnapshot: (snapshot) => void (state.snapshot = snapshot),
		setReads: (reads) => void (state.reads = reads),
		close: () =>
			new Promise<void>((resolve) => {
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
