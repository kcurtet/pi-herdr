import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import { MalformedCreateError } from "../src/client/topology.ts";
import { PEEK_CHARS } from "../src/herdr-types.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { socketEventTransport, type EventConnection } from "../src/transport/events.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

function client(server: FakeHerdr): HerdrClient {
	return createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
}

/** Waits (≤ 2 s, polled every 10 ms) until the fake received `count` requests of that method: an observable condition, never a fixed sleep. */
async function requested(server: FakeHerdr, method: string, count = 1): Promise<void> {
	const deadline = Date.now() + 2000;
	while (server.requests.filter((r) => r.method === method).length < count) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${method}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Opens a subscription and collects what arrives; `next()` resolves with the next item (event or "closed:<reason>"). */
function collector() {
	const queue: string[] = [];
	const waiters: (() => void)[] = [];
	const push = (item: string) => {
		queue.push(item);
		waiters.shift()?.();
	};
	return {
		push,
		async next(timeoutMs = 2000): Promise<string> {
			const deadline = Date.now() + timeoutMs;
			while (queue.length === 0) {
				if (Date.now() > deadline) throw new Error(`timeout waiting; got so far: ${queue.join(" | ")}`);
				await new Promise<void>((resolve) => {
					waiters.push(resolve);
					setTimeout(resolve, 10);
				});
			}
			return queue.shift()!;
		},
	};
}

function subscribe(c: HerdrClient, subscriptions: { type: string; pane_id?: string }[], sink: ReturnType<typeof collector>): EventConnection {
	return c.subscribe(subscriptions, {
		onEvent: (event) => sink.push(`event:${event.event}`),
		onClosed: (reason) => sink.push(`closed:${reason}`),
	});
}

describe("topology mutations against the fake server", () => {
	it("createTab sends {cwd, label, workspace_id, focus:false} and answers the three ids", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createTab({ cwd: "/tmp", label: "t-uno", workspaceId: "w1" });
		expect(fake.requests[1]).toEqual({ id: expect.any(String), method: "tab.create", params: { cwd: "/tmp", label: "t-uno", workspace_id: "w1", focus: false } });
		expect(created).toEqual({ paneId: "w1:p3", tabId: "w1:t2", workspaceId: "w1" });
		const snap = await client(fake).snapshot();
		expect(snap.tabs.map((t) => t.tab_id)).toEqual(["w1:t1", "w2:t1", "w1:t2"]);
		expect(snap.panes.find((p) => p.pane_id === created.paneId)).toMatchObject({ tab_id: "w1:t2", workspace_id: "w1", cwd: "/tmp" });
	});

	it("splitPane sends {direction:'right', cwd, target_pane_id, focus:false}", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).splitPane({ cwd: "/tmp", targetPaneId: "w1:p1" });
		expect(fake.requests[1]).toEqual({
			id: expect.any(String),
			method: "pane.split",
			params: { direction: "right", cwd: "/tmp", target_pane_id: "w1:p1", focus: false },
		});
		expect(created).toEqual({ paneId: "w1:p3", tabId: "w1:t1", workspaceId: "w1" });
	});

	it("createWorkspace sends {cwd, label, focus:false}", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorkspace({ cwd: "/tmp", label: "t-uno" });
		expect(fake.requests[1]?.params).toEqual({ cwd: "/tmp", label: "t-uno", focus: false });
		expect(created).toEqual({ paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3" });
	});

	// #69: a creation that ran on herdr's side but answers a shape we cannot parse — the error keeps whatever ids the reply did carry, so the caller can close what may exist.
	it("a malformed creation answer is a MalformedCreateError that keeps the ids the reply did carry (any of the three may be missing), whatever envelope they sat in", async () => {
		fake = await startFakeHerdr();
		fake.on("workspace.create", () => ({ result: { type: "workspace_created", workspace: { workspace_id: "w9" }, tab: { tab_id: "w9:t1" }, root_pane: { cwd: "/tmp" } } }));
		const c = client(fake);
		const err = await c.createWorkspace({ cwd: "/tmp", label: "x" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(MalformedCreateError);
		expect(err).toMatchObject({ ids: { workspaceId: "w9", tabId: "w9:t1" } });
		expect((err as Error).message).toMatch(/^herdr-tools: herdr workspace\.create — respuesta malformada \(pane_id ausente\)/);
		// A bare envelope: the ids are read wherever they are, the message is the same as before.
		fake.on("tab.create", () => ({ result: { type: "tab_created", tab: { workspace_id: "w1" } } }));
		const tabErr = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" }).catch((e: unknown) => e);
		expect(tabErr).toBeInstanceOf(MalformedCreateError);
		expect(tabErr).toMatchObject({ ids: { workspaceId: "w1" } });
		expect((tabErr as Error).message).toMatch(/^herdr-tools: herdr tab\.create — respuesta malformada \(esperado tab_created\.tab \+ root_pane\)/);
		fake.on("pane.split", () => ({ result: { type: "pane_info", pane: { pane_id: "w1:p9" } } }));
		const paneErr = await c.splitPane({ targetPaneId: "w1:p1" }).catch((e: unknown) => e);
		expect(paneErr).toMatchObject({ ids: { paneId: "w1:p9" } });
	});

	it("createWorktree (#38) sends {cwd, branch, path, label, focus:false} — no trust_repository — and answers the ids plus the worktree; the pane's cwd is the checkout", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/t-uno", path: "/.hd-worktrees/t-uno", label: "t-uno" });
		expect(fake.requests[1]).toEqual({ id: expect.any(String), method: "worktree.create", params: { cwd: "/repo", branch: "hd/t-uno", path: "/.hd-worktrees/t-uno", label: "t-uno", focus: false } });
		expect(created).toEqual({
			paneId: "w3:p1",
			tabId: "w3:t1",
			workspaceId: "w3",
			worktree: { path: "/.hd-worktrees/t-uno", branch: "hd/t-uno" },
		});
		const snap = await client(fake).snapshot();
		expect(snap.workspaces.find((w) => w.workspace_id === "w3")).toMatchObject({ label: "t-uno", worktree: { repo_root: "/repo", checkout_path: "/.hd-worktrees/t-uno", is_linked_worktree: true } });
		expect(snap.panes.find((p) => p.pane_id === "w3:p1")).toMatchObject({ cwd: "/.hd-worktrees/t-uno" });
	});

	it("removeWorktree (#38) sends {workspace_id} without force and answers {workspaceId, path, forced:false}; the branch is nobody's business here; unknown workspace keeps its code", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		await c.createWorktree({ cwd: "/repo", branch: "hd/t-uno", path: "/.hd-worktrees/t-uno", label: "t-uno" });
		expect(await c.removeWorktree("w3")).toEqual({ workspaceId: "w3", path: "/.hd-worktrees/t-uno", forced: false });
		expect(fake.requests[2]?.params).toEqual({ workspace_id: "w3" });
		expect((await c.snapshot()).workspaces.some((w) => w.workspace_id === "w3")).toBe(false);
		const err = await c.removeWorktree("w3").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError)).toMatchObject({ method: "worktree.remove", code: "workspace_not_found" });
	});

	it("removeWorktree: herdr's refusal on a dirty checkout keeps its code (`dirty_worktree_requires_force`, verified live)", async () => {
		fake = await startFakeHerdr();
		fake.on("worktree.remove", () => ({ error: { code: "dirty_worktree_requires_force", message: "fatal: '/.hd-worktrees/t-uno' contains modified or untracked files, use --force to delete it" } }));
		const err = await client(fake).removeWorktree("w3").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError).message).toBe("herdr-tools: herdr worktree.remove: dirty_worktree_requires_force — fatal: '/.hd-worktrees/t-uno' contains modified or untracked files, use --force to delete it");
	});

	it("a worktree answer of another shape is an explicit error", async () => {
		fake = await startFakeHerdr();
		fake.on("worktree.create", () => ({ result: { type: "workspace_created", workspace: { workspace_id: "w3" } } }));
		await expect(client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" })).rejects.toThrow(/herdr-tools: herdr worktree\.create — respuesta malformada \(esperado worktree_created\.workspace \+ tab \+ root_pane \+ worktree\)/);
		fake.on("worktree.remove", () => ({ result: { type: "ok" } }));
		await expect(client(fake).removeWorktree("w3")).rejects.toThrow(/herdr-tools: herdr worktree\.remove — respuesta malformada \(esperado worktree_removed\)/);
	});

	it("closeTab / closePane / closeWorkspace send the right id and expect {type:'ok'}; herdr errors travel with their code", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		await c.closeTab("w2:t1");
		await c.closePane("w1:p2");
		await c.closeWorkspace("w2");
		expect(fake.requests.slice(1).map((r) => [r.method, r.params])).toEqual([
			["tab.close", { tab_id: "w2:t1" }],
			["pane.close", { pane_id: "w1:p2" }],
			["workspace.close", { workspace_id: "w2" }],
		]);
		const err = await c.closeTab("w9:t9").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError).message).toBe("herdr-tools: herdr tab.close: tab_not_found — tab w9:t9 not found");
	});

	it("a close that answers something else than ok is an explicit error, never a silent success", async () => {
		fake = await startFakeHerdr();
		fake.on("tab.close", () => ({ result: { type: "closed" } }));
		await expect(client(fake).closeTab("w1:t1")).rejects.toThrow(/^herdr-tools: herdr tab\.close — respuesta malformada \(esperado ok\)/);
	});
});

describe("agent.start / agent.prompt against the fake server", () => {
	it("startAgent sends {name, kind, pane_id, args} and returns the agent (idle, interactive_ready)", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		const agent = await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		expect(fake.requests[2]?.params).toEqual({ name: "t-uno", kind: "pi", pane_id: paneId, args: [], timeout_ms: 60_000 });
		expect(agent).toMatchObject({ name: "t-uno", agent: "pi", pane_id: paneId, agent_status: "idle", interactive_ready: true });
	});

	it("promptAgent sends {target, text} without wait and returns the agent", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		const agent = await c.promptAgent({ target: "t-uno", text: "responde solo OK" });
		expect(fake.requests[3]?.params).toEqual({ target: "t-uno", text: "responde solo OK" });
		expect(agent.name).toBe("t-uno");
	});

	it("promptAgent with wait sends {target, text, wait:{until, timeout_ms}} and answers once the agent reaches `until` (the agent as it is THEN)", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		fake.setStatus(paneId, "working");
		let answered = false;
		const pending = c.promptAgent({ target: "t-uno", text: "¿2+2?", wait: { until: ["idle", "done", "blocked"], timeoutMs: 5_000 } }).then((a) => {
			answered = true;
			return a;
		});
		await requested(fake, "agent.prompt"); // parked by the fake: only a status change (or its 5 s deadline) answers it
		expect(answered).toBe(false); // held while the agent works
		fake.setStatus(paneId, "done");
		expect(await pending).toMatchObject({ name: "t-uno", agent_status: "done" });
		expect(fake.requests[3]?.params).toEqual({ target: "t-uno", text: "¿2+2?", wait: { until: ["idle", "done", "blocked"], timeout_ms: 5_000 } });
	});

	it("promptAgent with wait: the deadline first → HerdrMethodError timeout; the wait observes changes after the submission", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		fake.setStatus(paneId, "working");
		const err = await c.promptAgent({ target: "t-uno", text: "tarda", wait: { until: ["idle", "done", "blocked"], timeoutMs: 40 } }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError).code).toBe("timeout");
		const settled = c.promptAgent({ target: "t-uno", text: "ya", wait: { until: ["idle", "done", "blocked"], timeoutMs: 5_000 } });
		await requested(fake, "agent.prompt", 2); // parked before the status changes: the wait only observes changes after the submission
		fake.setStatus(paneId, "idle");
		expect(await settled).toMatchObject({ agent_status: "idle" });
	});

	it("the waits of herdr_ask (prompt with wait, agent.wait) travel through a wire that outlives them (ASK_WIRE_TIMEOUT_MS = the longest wait + 15 s): shortened, that wire is the one that cuts a parked wait — never the slow one", async () => {
		fake = await startFakeHerdr();
		const c = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, wireTimeouts: { ask: 60 } });
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		fake.setStatus(paneId, "working");
		const held = await c.promptAgent({ target: "t-uno", text: "tarda", wait: { until: ["idle", "done", "blocked"], timeoutMs: 5_000 } }).catch((e: unknown) => e);
		expect(held).toBeInstanceOf(HerdrToolsError);
		expect((held as HerdrToolsError).message).toMatch(/^herdr-tools: herdr agent\.prompt — timeout tras 60 ms sin respuesta/);
		const waited = await c.waitAgent({ target: "t-uno", until: ["idle", "done", "blocked"], timeoutMs: 5_000 }).catch((e: unknown) => e);
		expect(waited).toBeInstanceOf(HerdrToolsError);
		expect((waited as HerdrToolsError).message).toMatch(/^herdr-tools: herdr agent\.wait — timeout tras 60 ms sin respuesta/);
	});

	it("a blocked agent → HerdrMethodError agent_blocked (nothing was sent)", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		fake.setStatus(paneId, "blocked");
		const err = await c.promptAgent({ target: "t-uno", text: "hola" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as HerdrMethodError).code).toBe("agent_blocked");
		expect((err as HerdrMethodError).message).toMatch(/^herdr-tools: herdr agent\.prompt: agent_blocked — /);
	});

	it("waitAgent sends {target, until, timeout_ms}; accepts the live agent_info shape and the schema's wait_matched", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await c.startAgent({ name: "t-uno", kind: "pi", paneId, args: [], timeoutMs: 60_000 });
		const event = await c.waitAgent({ target: "t-uno", until: ["idle", "done", "blocked"], timeoutMs: 5_000 });
		expect(fake.requests[3]?.params).toEqual({ target: "t-uno", until: ["idle", "done", "blocked"], timeout_ms: 5_000 });
		expect(event).toMatchObject({ event: "pane_agent_status_changed", data: { pane_id: paneId, agent_status: "idle" } });
		fake.on("agent.wait", () => ({ result: { type: "wait_matched", event: { event: "pane_agent_status_changed", data: { pane_id: paneId, agent_status: "idle" } } } }));
		expect(await c.waitAgent({ target: "t-uno", until: ["idle"], timeoutMs: 5_000 })).toEqual({ event: "pane_agent_status_changed", data: { pane_id: paneId, agent_status: "idle" } });
		fake.on("agent.wait", () => ({ result: { type: "something_else" } }));
		await expect(c.waitAgent({ target: "t-uno", until: ["idle"], timeoutMs: 5_000 })).rejects.toThrow(/^herdr-tools: herdr agent\.wait — respuesta malformada/);
	});

	it("duplicate name → herdr error with its code", async () => {
		fake = await startFakeHerdr();
		const c = client(fake);
		const { paneId } = await c.createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		await expect(c.startAgent({ name: "beta", kind: "pi", paneId, args: [], timeoutMs: 60_000 })).rejects.toThrow(/agent_name_taken/);
	});
});

describe("subscription connection (events.subscribe on a long-lived connection)", () => {
	it("handshake answers subscription_started on the SAME connection; events arrive as {event, data} lines", async () => {
		fake = await startFakeHerdr();
		const sink = collector();
		const conn = subscribe(client(fake), [{ type: "tab.created" }, { type: "pane.created" }], sink);
		await conn.started;
		expect(fake.requests[0]?.method).toBe("events.subscribe");
		expect(fake.requests[0]?.params).toEqual({ subscriptions: [{ type: "tab.created" }, { type: "pane.created" }] });
		expect(fake.subscriptions).toEqual([[{ type: "tab.created" }, { type: "pane.created" }]]);
		await client(fake).createTab({ cwd: "/tmp", label: "x", workspaceId: "w1" });
		expect(await sink.next()).toBe("event:tab_created");
		expect(await sink.next()).toBe("event:pane_created");
		conn.close();
		await new Promise((r) => setTimeout(r, 20));
		expect(fake.subscriptions).toEqual([]);
		expect(sink).toHaveProperty("push"); // no "closed" line: our own close is not reported
	});

	it("status changes are PER PANE: without pane_id herdr refuses with invalid_request and closes", async () => {
		fake = await startFakeHerdr();
		const sink = collector();
		const conn = subscribe(client(fake), [{ type: "pane.agent_status_changed" }], sink);
		await expect(conn.started).rejects.toThrow(/^herdr-tools: herdr events\.subscribe: invalid_request — invalid request: missing field `pane_id`/);
		conn.close();
	});

	it("a per-pane status subscription only delivers its pane; the snapshot changes with it", async () => {
		fake = await startFakeHerdr();
		const sink = collector();
		const conn = subscribe(client(fake), [{ type: "pane.agent_status_changed", pane_id: "w2:p1" }], sink);
		await conn.started;
		fake.setStatus("w1:p1", "idle"); // other pane: not delivered
		fake.setStatus("w2:p1", "working");
		expect(await sink.next()).toBe("event:pane_agent_status_changed");
		const status = (await client(fake).snapshot()).agents.find((a) => a.pane_id === "w2:p1")?.agent_status;
		expect(status).toBe("working");
		conn.close();
	});

	it("the connection dropping after the handshake → onClosed once", async () => {
		fake = await startFakeHerdr();
		const sink = collector();
		const conn = subscribe(client(fake), [{ type: "tab.closed" }], sink);
		await conn.started;
		fake.dropSubscriptions();
		expect(await sink.next()).toMatch(/^closed:/);
		await new Promise((r) => setTimeout(r, 20));
		expect(sink).toHaveProperty("push");
	});

	it("a non-JSON line before the handshake → started rejects with a §10 error (never guesses)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-herdr-garbage-"));
		const path = join(dir, "herdr.sock");
		const server = createServer((sock) => {
			sock.on("data", () => sock.end("garbage before the handshake\n")); // any request → garbage
			sock.on("error", () => {});
		});
		await new Promise<void>((resolve) => server.listen(path, () => resolve()));
		const sink = collector();
		const conn = socketEventTransport({ socketPath: path }).open({
			subscriptions: [{ type: "tab.closed" }],
			handlers: { onEvent: () => sink.push("event"), onClosed: (reason) => sink.push(`closed:${reason}`) },
		});
		await expect(conn.started).rejects.toThrow(/^herdr-tools: herdr events\.subscribe — línea no es JSON: garbage before the handshake$/);
		await new Promise((r) => setTimeout(r, 20));
		// nothing was streaming: no close, no event (the collector times out)
		expect(await sink.next(50).then(() => "something", () => "nothing")).toBe("nothing");
		conn.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	});

	it("no herdr at the path → started rejects as 'sin herdr'", async () => {
		const conn = socketEventTransport({ socketPath: "/tmp/fake-herdr-does-not-exist/herdr.sock" }).open({
			subscriptions: [{ type: "tab.closed" }],
			handlers: { onEvent: () => {}, onClosed: () => {} },
		});
		await expect(conn.started).rejects.toThrow(/^herdr-tools: sin herdr \(socket .* inaccesible — ENOENT\)/);
	});

	it("after the handshake: empty lines, non-JSON and unknown lines are ignored (non-JSON/unknown reported as notices) — the stream stays up", async () => {
		const dir = mkdtempSync(join(tmpdir(), "herdr-raw-"));
		const socketPath = join(dir, "herdr.sock");
		const server: Server = createServer((sock) => {
			let buffer = "";
			sock.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				const end = buffer.indexOf("\n");
				if (end < 0) return;
				const request = JSON.parse(buffer.slice(0, end));
				sock.write(`${JSON.stringify({ id: request.id, result: { type: "subscription_started" } })}\n`);
				sock.write("\n");
				sock.write("garbage\n");
				sock.write(`${JSON.stringify({ type: "something_else", data: { a: 1 } })}\n`);
				sock.write(`${JSON.stringify({ event: "tab_closed", data: { tab_id: "w1:t9" } })}\n`);
			});
		});
		await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
		const notices: string[] = [];
		const events: string[] = [];
		const closed: string[] = [];
		try {
			const conn = socketEventTransport({ socketPath }).open({
				subscriptions: [{ type: "tab.closed" }],
				handlers: {
					onEvent: (event) => events.push(event.event),
					onClosed: (reason) => closed.push(reason),
					onNotice: (reason) => notices.push(reason),
				},
			});
			await conn.started;
			const deadline = Date.now() + 2000;
			while (events.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
			conn.close();
			expect(events).toEqual(["tab_closed"]);
			expect(notices).toEqual([`línea no es JSON: ${"garbage".slice(0, PEEK_CHARS)}`, 'línea no reconocida: {"type":"something_else","data":{"a":1}}']);
			expect(closed).toEqual([]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
