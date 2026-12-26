import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { DISPATCH_NOTE_TYPE } from "../index.ts";
import { HerdrUnavailableError } from "../src/errors.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

interface Registered {
	name: string;
	label: string;
	description: string;
	parameters: { $id?: string; required?: string[]; properties: Record<string, unknown> };
	execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
}

interface Sent {
	customType: string;
	content: string;
	display?: boolean;
	details?: Record<string, unknown>;
}

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

/** Structural stand-in for the pi API surface this extension uses. `branch` seeds the session: what a previous run appended (a resume). */
function fakePi(branch: unknown[] = []) {
	const tools = new Map<string, Registered>();
	const handlers = new Map<string, Handler>();
	const sent: { message: Sent; options: { triggerTurn?: boolean } | undefined }[] = [];
	const sendMessage = vi.fn((message: Sent, options?: { triggerTurn?: boolean }) => void sent.push({ message, options }));
	/** The session file, in memory: `appendEntry` adds here (by reference, like pi's in-memory entry) and `getBranch()` reads it back. */
	const entries: unknown[] = [...branch];
	const appendEntry = vi.fn((customType: string, data?: unknown) => void entries.push({ type: "custom", customType, data }));
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		on: (event: string, handler: Handler) => void handlers.set(event, handler),
		sendMessage,
		appendEntry,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		sent,
		sendMessage,
		entries,
		appendEntry,
		/** Without a payload a shutdown is a `quit` (what pi emits on exit); the other reasons pass theirs. */
		async emit(event: "session_start" | "session_shutdown", payload: Record<string, unknown> = event === "session_shutdown" ? { reason: "quit" } : {}): Promise<void> {
			const h = handlers.get(event);
			if (!h) throw new Error(`${event} handler not registered`);
			await h({ type: event, ...payload }, { sessionManager: { getBranch: () => entries } });
		},
	};
}

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };

function inHerdr(server: FakeHerdr, branch: unknown[] = [], transport?: Transport) {
	const f = fakePi(branch);
	extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath }, cwd: "/tmp", transport });
	return f;
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timeout waiting for the notifications");
		await new Promise((r) => setTimeout(r, 10));
	}
}

const TOOL_NAMES = ["herdr_status", "herdr_read", "herdr_dispatch", "herdr_close", "herdr_watch", "herdr_unwatch"];

describe("extension glue", () => {
	it("registers the six tools with $id schemas and model-facing descriptions", () => {
		const f = fakePi();
		extension(f.pi, { env: {} });
		expect([...f.tools.keys()]).toEqual(TOOL_NAMES);
		const status = f.tools.get("herdr_status")!;
		expect(status.parameters.$id).toBe("HerdrStatusParams");
		expect(status.parameters.required).toBeUndefined();
		expect(status.description).toMatch(/scope/);
		expect(status.description).toMatch(/lines/);
		const read = f.tools.get("herdr_read")!;
		expect(read.parameters.$id).toBe("HerdrReadParams");
		expect(read.parameters.required).toEqual(["target"]);
		expect(read.description).toMatch(/pane_id/);
		expect(read.description).toMatch(/200/);
		const dispatch = f.tools.get("herdr_dispatch")!;
		expect(dispatch.parameters.$id).toBe("HerdrDispatchParams");
		expect(dispatch.parameters.required).toBeUndefined();
		expect(Object.keys(dispatch.parameters.properties).sort()).toEqual(["cwd", "keepOpen", "kind", "name", "task", "taskRef", "topology"]);
		expect(dispatch.description).toMatch(/`task` \(texto\) o `taskRef`/);
		expect(dispatch.description).toMatch(/llega como mensaje que dispara tu turno/);
		expect(dispatch.description).toMatch(/settled \(idle\|done\)/);
		expect(dispatch.description).toMatch(/keepOpen/);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/despachos de esta sesión/);
	});

	it("sin HERDR_ENV: session_start warns once (visible, no triggerTurn); tools still registered; calling them fails with the clear error", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" } });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = f.sendMessage.mock.calls[0] as [{ customType: string; content: string; display: boolean }, { triggerTurn?: boolean } | undefined];
		expect(message.customType).toBe("herdr-tools-unavailable");
		expect(message.display).toBe(true);
		expect(message.content).toMatch(/^herdr-tools: sin herdr \(HERDR_ENV ausente\)/);
		expect(options?.triggerTurn).not.toBe(true);
		expect(f.tools.size).toBe(6);
		await expect(f.tools.get("herdr_status")!.execute("c1", {})).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_read")!.execute("c2", { target: "alpha" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_dispatch")!.execute("c3", { task: "x y z" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_close")!.execute("c4", { targets: ["x"] })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		// shutdown without herdr: nothing to close, nothing thrown
		await f.emit("session_shutdown");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("protocol mismatch at startup → one warning naming both protocols, no subscription attempted", async () => {
		fake = await startFakeHerdr({ protocol: 21 });
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		expect(f.sent[0]?.message.content).toBe("herdr-tools: sin herdr (protocolo 21 ≠ 22) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch y herdr_unwatch devolverán este error.");
		expect(fake.requests.map((r) => r.method)).toEqual(["ping"]);
	});

	it("malformed pong at session_start → visible error notice (not swallowed), no triggerTurn", async () => {
		fake = await startFakeHerdr();
		fake.on("ping", () => ({ result: { type: "pong", version: "0.9.5" } }));
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = f.sendMessage.mock.calls[0] as [{ customType: string; content: string; display: boolean }, { triggerTurn?: boolean } | undefined];
		expect(message.customType).toBe("herdr-tools-error");
		expect(message.display).toBe(true);
		expect(message.content).toMatch(/^herdr-tools: extensión con problemas al contactar herdr — herdr ping — respuesta malformada \(esperado pong/);
		expect(options?.triggerTurn).not.toBe(true);
	});

	it("the subscription refused at startup → one visible warning without turn; the tools still work", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("events.subscribe", { code: "invalid_request", message: "nope" });
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = f.sendMessage.mock.calls[0] as [{ customType: string; content: string }, { triggerTurn?: boolean } | undefined];
		expect(message.customType).toBe("herdr-tools-error");
		expect(message.content).toMatch(/^herdr-tools: suscripción de eventos no disponible — herdr events\.subscribe: invalid_request — nope; los eventos de los despachos pueden no llegar/);
		expect(options?.triggerTurn).not.toBe(true);
	});

	it("inside herdr: session_start is silent and subscribes globally; the read tools return the tree / the clean lines", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		await f.emit("session_start");
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(fake.requests[1]?.method).toBe("events.subscribe");
		expect(fake.requests[1]?.params).toEqual({
			subscriptions: [
				{ type: "pane.created" },
				{ type: "pane.closed" },
				{ type: "pane.exited" },
				{ type: "tab.closed" },
				{ type: "workspace.closed" },
				{ type: "worktree.removed" },
			],
		});
		const st = await f.tools.get("herdr_status")!.execute("c1", { lines: 1 });
		expect(st.content[0]?.type).toBe("text");
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		expect(st.content[0]?.text).toContain("● alpha pi w1:p1 working ~/dev/pi-herdr");
		const rd = await f.tools.get("herdr_read")!.execute("c2", { target: "alpha", lines: 2 });
		expect(rd.content[0]?.text).toBe("todo listo\n186 passed");
		expect(fake.requests.filter((r) => r.method === "agent.read").length).toBe(4); // 3 from status + 1 from read
	});

	it("the feed is re-armed after EVERY successful tool call (spec §6.2): idle after a herdr-less start → the next status/read/close subscribes; a refused re-arm is a warning, the tool's result stands", async () => {
		fake = await startFakeHerdr();
		let down = true;
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport });
		await f.emit("session_start");
		// herdr was not there at startup: one notice, no subscription attempted, the feed stays idle
		expect(f.sent.map((s) => s.message.content)).toEqual(["herdr-tools: sin herdr (socket inaccesible — ENOENT) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch y herdr_unwatch devolverán este error."]);
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		down = false;
		fake.failOnce("events.subscribe", { code: "invalid_request", message: "nope" });
		const st = await f.tools.get("herdr_status")!.execute("c1", { lines: 0 });
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)'); // the result stands
		expect(f.sent).toHaveLength(2);
		expect(f.sent[1]?.message.content).toMatch(/^herdr-tools: suscripción de eventos no disponible — herdr events\.subscribe: invalid_request — nope; los eventos de los despachos pueden no llegar \(se reintenta en cada tool call\)$/);
		expect(f.sent[1]?.options?.triggerTurn).not.toBe(true);
		// the next successful tool call re-arms it: subscribed, no new message
		const rd = await f.tools.get("herdr_read")!.execute("c2", { target: "alpha", lines: 1 });
		expect(rd.content[0]?.text).toBe("186 passed");
		expect(fake.requests.filter((r) => r.method === "events.subscribe")).toHaveLength(2);
		expect(fake.subscriptions).toHaveLength(1);
		expect(f.sent).toHaveLength(2);
	});

	it("tool errors travel as the §10 message (no wrapping, no stack)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		await f.emit("session_start");
		await expect(f.tools.get("herdr_read")!.execute("c1", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost" — no existe; agentes: alpha/);
	});
});

describe("extension glue: dispatch lifecycle end to end", () => {
	it("tracer bullet: herdr_dispatch in a tab → settled notification with triggerTurn, tab auto-closed; details carry the ids", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const res = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "responde solo OK" });
		const paneId = String((res.details as { paneId: string }).paneId);
		expect(res.content[0]?.text).toMatch(new RegExp(`^Despachado responde-solo en ${paneId.replace(":", "\\:")} \\(task hd-1 · tab w1:t2\\)\\. Recibirás el resultado como evento; sigue con tu trabajo\\.$`));
		expect(res.details).toEqual({ agent: "responde-solo", taskId: "hd-1", paneId: "w1:p3", tabId: "w1:t2", workspaceId: "w1", keepOpen: false, initialBlocked: false });
		expect(f.sendMessage).not.toHaveBeenCalled(); // nothing yet: the result is a notification, not the reply

		fake.setStatus("w1:p3", "working");
		await new Promise((r) => setTimeout(r, 120));
		fake.setStatus("w1:p3", "done");
		await until(() => f.sent.length === 1);
		expect(f.sent[0]?.message).toEqual({ customType: DISPATCH_NOTE_TYPE, content: "[responde-solo] settled (done)\n\nOK", display: true, details: { agent: "responde-solo", kind: "settled", state: "done", keepOpen: false } });
		expect(f.sent[0]?.options).toEqual({ triggerTurn: true });
		expect(fake.requests.filter((r) => r.method === "tab.close").map((r) => r.params)).toEqual([{ tab_id: "w1:t2" }]);

		// herdr_close on the closed dispatch: idempotent text, no new message
		const closed = await f.tools.get("herdr_close")!.execute("c2", { targets: ["responde-solo"] });
		expect(closed.content[0]?.text).toBe("responde-solo ya estaba cerrado");
		expect(f.sent).toHaveLength(1);
	});

	it("keepOpen dispatch → settled notification with the note, pane alive; herdr_close closes it; session_shutdown closes what is left", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const a = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "keep uno", keepOpen: true });
		const b = await f.tools.get("herdr_dispatch")!.execute("c2", { task: "otro dos", keepOpen: true });
		const aDetails = a.details as { paneId: string; tabId: string };
		const bDetails = b.details as { paneId: string; tabId: string };
		expect(aDetails.tabId).not.toBe(bDetails.tabId);
		await new Promise((r) => setTimeout(r, 150));

		fake.setStatus(aDetails.paneId, "working");
		await new Promise((r) => setTimeout(r, 120));
		fake.setStatus(aDetails.paneId, "done");
		await until(() => f.sent.length === 1);
		expect(f.sent[0]?.message.content).toBe("[keep-uno] settled (done)\n\nOK\n\n(keepOpen: el pane queda abierto — ciérralo con herdr_close; herdr_send llega en #40)");
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);

		const closed = await f.tools.get("herdr_close")!.execute("c3", { targets: ["keep-uno"] });
		expect(closed.content[0]?.text).toBe(`keep-uno cerrado (tab ${aDetails.tabId})`);

		// shutdown: the remaining live dispatch is closed, nothing thrown, no message needed
		await f.emit("session_shutdown");
		expect(fake.requests.filter((r) => r.method === "tab.close").map((r) => r.params)).toEqual([{ tab_id: aDetails.tabId }, { tab_id: bDetails.tabId }]);
		expect(fake.subscriptions).toEqual([]);
		await f.emit("session_shutdown"); // idempotent
		expect(fake.requests.filter((r) => r.method === "tab.close")).toHaveLength(2);
	});

	it("session_shutdown: a dispatch whose close fails is reported in one visible warning (no turn) naming what to close by hand; the others still close", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const a = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "keep uno", keepOpen: true });
		const b = await f.tools.get("herdr_dispatch")!.execute("c2", { task: "otro dos", keepOpen: true });
		const tabs = [a, b].map((r) => (r.details as { tabId: string }).tabId);
		const paneIds = [a, b].map((r) => (r.details as { paneId: string }).paneId);
		// registered and watched: the live subscription carries both panes' status entries
		await until(() => {
			const watched = fake!.subscriptions.flat().map((s) => s.pane_id);
			return paneIds.every((id) => watched.includes(id));
		});
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		await f.emit("session_shutdown");
		expect(fake.requests.filter((r) => r.method === "tab.close").map((r) => r.params.tab_id)).toEqual(tabs);
		expect(f.sent).toHaveLength(1);
		expect(f.sent[0]?.message.content).toBe("herdr-tools: despachos que NO se cerraron en el shutdown — ciérralos a mano: keep-uno NO cerrado — herdr tab.close: internal_error — boom");
		expect(f.sent[0]?.options?.triggerTurn).not.toBe(true);
	});

	it("a dispatch failure (agent.start) rolls back and the tool throws the §10 error; nothing is registered", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pane busy" });
		const f = inHerdr(fake);
		await f.emit("session_start");
		await expect(f.tools.get("herdr_dispatch")!.execute("c1", { task: "x y z" })).rejects.toThrow(
			/^herdr-tools: herdr_dispatch rollback \(tab w1:t2\) — herdr agent\.start: agent_start_failed — pane busy; tab w1:t2 cerrado$/,
		);
		expect(fake.requests.filter((r) => r.method === "tab.close")).toHaveLength(1);
		await f.emit("session_shutdown");
		expect(fake.requests.filter((r) => r.method === "tab.close")).toHaveLength(1);
	});
});

describe("extension glue: the registry travels in the session (#36)", () => {
	interface Run {
		entries: unknown[];
		appendEntry: ReturnType<typeof vi.fn>;
		sent: { message: Sent; options: { triggerTurn?: boolean } | undefined }[];
		tools: Map<string, Registered>;
		emit(event: "session_start" | "session_shutdown"): Promise<void>;
	}
	interface Crashed {
		first: Run;
		second: Run;
		agent: string;
		paneId: string;
		tabId: string;
	}
	/**
	 * A first run that dispatches and then finds herdr gone when it shuts down: the close
	 * fails, the record stays live in the session entries. The second run resumes that
	 * session against the same herdr (the agent is still there, working).
	 */
	async function crashedRun(server: FakeHerdr, args: Record<string, unknown> = { task: "responde solo OK" }): Promise<Crashed> {
		let down = false;
		const real = socketTransport({ socketPath: server.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const first = inHerdr(server, [], transport);
		await first.emit("session_start");
		const res = await first.tools.get("herdr_dispatch")!.execute("c1", args);
		const details = res.details as { agent: string; paneId: string; tabId: string };
		server.setStatus(details.paneId, "working");
		down = true;
		await first.emit("session_shutdown");
		expect(first.sent.map((s) => s.message.customType)).toEqual(["herdr-tools-error"]);
		expect(first.appendEntry).toHaveBeenCalledTimes(1);
		return { first, second: inHerdr(server, first.entries), ...details };
	}

	it("herdr_dispatch appends ONE `herdr-dispatch` entry with the whole record; the resume rebuilds the registry from it, re-arms the dispatch (visible, no turn) and its settle auto-closes + appends the close", async () => {
		fake = await startFakeHerdr();
		const { first, second, agent, paneId, tabId } = await crashedRun(fake);
		expect(first.appendEntry).toHaveBeenCalledWith("herdr-dispatch", { agent, taskId: "hd-1", topology: "tab", targetId: tabId, paneId, tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: false, createdAt: expect.any(Number), status: "live", kind: "pi", title: "responde solo OK" });
		expect(first.entries).toHaveLength(1);

		const before = fake!.requests.length;
		await second.emit("session_start");
		expect(second.sent).toEqual([{ message: { customType: "herdr-tools-info", content: `herdr-tools: vigilancia re-armada para: ${agent} (working).`, display: true }, options: undefined }]);
		expect(second.appendEntry).not.toHaveBeenCalled(); // re-arming is not a dispatch
		// registry → ping → snapshot (the reconcile) → subscription
		expect(fake!.requests.slice(before, before + 3).map((r) => r.method)).toEqual(["ping", "session.snapshot", "events.subscribe"]);
		expect(fake!.subscriptions.flat().map((s) => s.pane_id).filter((id) => id !== undefined)).toEqual([paneId]);

		fake!.setStatus(paneId, "done");
		await until(() => second.sent.length === 2);
		expect(second.sent[1]?.message).toEqual({ customType: DISPATCH_NOTE_TYPE, content: `[${agent}] settled (done)\n\nOK`, display: true, details: { agent, kind: "settled", state: "done", keepOpen: false } });
		expect(second.sent[1]?.options).toEqual({ triggerTurn: true });
		expect(fake!.requests.filter((r) => r.method === "tab.close").map((r) => r.params)).toEqual([{ tab_id: tabId }]);
		expect(second.appendEntry).toHaveBeenCalledTimes(1);
		expect(second.appendEntry).toHaveBeenCalledWith("herdr-dispatch-close", { agent });
		// the record in the session: opened, then closed — and the open entry still says `live`
		expect(second.entries).toEqual([
			{ type: "custom", customType: "herdr-dispatch", data: expect.objectContaining({ agent, status: "live" }) },
			{ type: "custom", customType: "herdr-dispatch-close", data: { agent } },
		]);
		// a third start over the same session: nothing live, nothing to say, nothing written
		const third = inHerdr(fake!, second.entries);
		await third.emit("session_start");
		expect(third.sent).toEqual([]);
		expect(third.appendEntry).not.toHaveBeenCalled();
	});

	it("resume when the agent is gone: closed at start (no close call), one close entry, the summary is visible without a turn", async () => {
		fake = await startFakeHerdr();
		const { second, agent, paneId } = await crashedRun(fake);
		fake!.removePane(paneId); // closed by hand while pi was not running
		await second.emit("session_start");
		expect(second.sent).toEqual([{ message: { customType: "herdr-tools-info", content: `herdr-tools: despachos cerrados al arrancar porque su agente ya no está en herdr: ${agent}.`, display: true }, options: undefined }]);
		expect(fake!.requests.some((r) => /^(tab|pane|workspace)\.close$/.test(r.method))).toBe(false);
		expect(second.appendEntry).toHaveBeenCalledTimes(1);
		expect(second.appendEntry).toHaveBeenCalledWith("herdr-dispatch-close", { agent });
		const closed = await second.tools.get("herdr_close")!.execute("c2", { targets: [agent] });
		expect(closed.content[0]?.text).toBe(`${agent} ya estaba cerrado`);
	});

	it("resume when herdr does not answer the snapshot: ONE visible warning, no turn, the start resolves, the dispatch stays live (herdr_close knows it) and nothing is written", async () => {
		fake = await startFakeHerdr();
		const { second, agent, tabId } = await crashedRun(fake);
		fake!.failOnce("session.snapshot", { code: "internal_error", message: "boom" });
		await expect(second.emit("session_start")).resolves.toBeUndefined();
		expect(second.sent).toEqual([
			{
				message: { customType: "herdr-tools-error", content: `herdr-tools: el registro de despachos no se pudo reconciliar con herdr — herdr session.snapshot: internal_error — boom; quedan vivos SIN vigilar: ${agent} — ciérralos con herdr_close, o vuelve a arrancar cuando herdr responda.`, display: true },
				options: undefined,
			},
		]);
		expect(second.appendEntry).not.toHaveBeenCalled();
		// by hand, the dispatch is this session's: closed, and now the session says so
		const closed = await second.tools.get("herdr_close")!.execute("c2", { targets: [agent] });
		expect(closed.content[0]?.text).toBe(`${agent} cerrado (tab ${tabId})`);
		expect(second.appendEntry).toHaveBeenCalledWith("herdr-dispatch-close", { agent });
	});

	it("an old session (entries of the extension before the rewrite) resumes the same way", async () => {
		fake = await startFakeHerdr();
		const legacy = [
			{ type: "message", message: { role: "user", content: "lanza beta" } },
			{
				type: "custom",
				customType: "dispatch-record",
				data: { agent: "beta", taskId: "hd-7", topology: "tab", targetId: "w2:t1", paneId: "w2:p1", cwd: "/home/kx/dev/nyx", keepOpen: false, createdAt: 1700000000000, status: "live", piArgs: ["--no-skills"], task: "arregla el ticket 9", kind: "pi" },
			},
		];
		const f = inHerdr(fake, legacy);
		await f.emit("session_start");
		expect(f.sent).toEqual([
			{
				message: {
					customType: "herdr-tools-info",
					content:
						"herdr-tools: vigilancia re-armada para: beta (idle). beta está idle: no recibirás otro settled de él hasta que vuelva a trabajar.",
					display: true,
				},
				options: undefined,
			},
		]);
		const reads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
		const before = reads();
		fake!.setStatus("w2:p1", "working");
		await until(() => reads() > before); // the debounced snapshot read that takes `working` as the baseline
		fake!.setStatus("w2:p1", "done");
		await until(() => f.sent.length === 2);
		expect(f.sent[1]?.message).toMatchObject({ customType: DISPATCH_NOTE_TYPE, details: { agent: "beta", kind: "settled", state: "done", keepOpen: false } });
		expect(f.sent[1]?.options).toEqual({ triggerTurn: true });
		expect(fake!.requests.filter((r) => r.method === "tab.close").map((r) => r.params)).toEqual([{ tab_id: "w2:t1" }]);
		expect(f.appendEntry.mock.calls).toEqual([["herdr-dispatch", expect.objectContaining({ agent: "beta", tabId: "w2:t1", workspaceId: "w2", title: "arregla el ticket 9" })], ["herdr-dispatch-close", { agent: "beta" }]]);
	});

	it("session_shutdown closes what is live and appends ONE close entry per dispatch; a second shutdown appends nothing", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const a = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "keep uno", keepOpen: true });
		const b = await f.tools.get("herdr_dispatch")!.execute("c2", { task: "otro dos", keepOpen: true });
		const agents = [a, b].map((r) => (r.details as { agent: string }).agent);
		expect(f.appendEntry.mock.calls.map((c) => c[0])).toEqual(["herdr-dispatch", "herdr-dispatch"]);
		await f.emit("session_shutdown");
		expect(f.appendEntry.mock.calls.slice(2)).toEqual([
			["herdr-dispatch-close", { agent: agents[0] }],
			["herdr-dispatch-close", { agent: agents[1] }],
		]);
		await f.emit("session_shutdown");
		expect(f.appendEntry).toHaveBeenCalledTimes(4);
		expect(f.sent).toEqual([]);
		// the next start of this session finds both closed: silent
		const next = inHerdr(fake, f.entries);
		await next.emit("session_start");
		expect(next.sent).toEqual([]);
		expect((await next.tools.get("herdr_close")!.execute("c3", { targets: agents })).content[0]?.text).toBe(`${agents[0]} ya estaba cerrado\n${agents[1]} ya estaba cerrado`);
	});

	it("a session that cannot hold the entry (appendEntry throws): the dispatch stands, one visible warning says a resume will not remember it", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		f.appendEntry.mockImplementationOnce(() => {
			throw new Error("ENOSPC: no space left on device");
		});
		await f.emit("session_start");
		const res = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "keep uno", keepOpen: true });
		expect(res.details).toMatchObject({ agent: "keep-uno", taskId: "hd-1" });
		expect(f.sent).toEqual([{ message: { customType: "herdr-tools-error", content: "herdr-tools: el registro de despachos no se pudo guardar en la sesión — ENOSPC: no space left on device; un resume no recordará este cambio", display: true }, options: undefined }]);
		await f.emit("session_shutdown");
		expect(f.sent).toHaveLength(1);
		expect(f.appendEntry).toHaveBeenCalledTimes(2);
	});
});

describe("extension glue: session_shutdown closes the dispatches only on quit and new (ruling D3)", () => {
	const REASONS = ["quit", "new", "reload", "resume", "fork"] as const;
	/** A session with two live keepOpen dispatches. */
	async function withDispatches(server: FakeHerdr) {
		const f = inHerdr(server);
		await f.emit("session_start");
		const a = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "keep uno", keepOpen: true });
		const b = await f.tools.get("herdr_dispatch")!.execute("c2", { task: "otro dos", keepOpen: true });
		const tabs = [a, b].map((r) => (r.details as { tabId: string }).tabId);
		return { f, tabs };
	}
	const closes = (server: FakeHerdr) => server.requests.filter((r) => r.method === "tab.close").map((r) => r.params.tab_id);

	it.each(["quit", "new"] as const)("reason %s: every live dispatch is closed (one entry each), nothing thrown, no message", async (reason) => {
		fake = await startFakeHerdr();
		const { f, tabs } = await withDispatches(fake);
		await f.emit("session_shutdown", { reason });
		expect(closes(fake)).toEqual(tabs);
		expect(f.appendEntry.mock.calls.slice(2)).toEqual([
			["herdr-dispatch-close", { agent: "keep-uno" }],
			["herdr-dispatch-close", { agent: "otro-dos" }],
		]);
		expect(f.sent).toEqual([]);
		expect(fake!.subscriptions).toEqual([]);
		// idempotent
		await f.emit("session_shutdown", { reason });
		expect(closes(fake)).toHaveLength(2);
		expect(f.appendEntry).toHaveBeenCalledTimes(4);
		// the next start of this session: both closed, silent
		const next = inHerdr(fake!, f.entries);
		await next.emit("session_start");
		expect(next.sent).toEqual([]);
	});

	it.each(["reload", "resume", "fork"] as const)("reason %s: nothing is closed and nothing is written — the dispatches stay live for the next start", async (reason) => {
		fake = await startFakeHerdr();
		const { f } = await withDispatches(fake);
		await f.emit("session_shutdown", { reason });
		expect(closes(fake)).toEqual([]);
		expect(f.appendEntry).toHaveBeenCalledTimes(2);
		expect(f.sent).toEqual([]);
		await until(() => fake!.subscriptions.length === 0); // the feed of the old runtime is gone
		// the same session started again (a reload, or coming back to it): both re-armed, nothing closed
		const again = inHerdr(fake!, f.entries);
		await again.emit("session_start");
		expect(again.sent).toEqual([{ message: { customType: "herdr-tools-info", content: "herdr-tools: vigilancia re-armada para: keep-uno (idle), otro-dos (idle). keep-uno, otro-dos están idle: no recibirás otro settled de ellos hasta que vuelvan a trabajar.", display: true }, options: undefined }]);
		expect(closes(fake)).toEqual([]);
	});

	it.each(["reload", "resume", "fork"] as const)("reason %s towards ANOTHER session: the dispatches stay orphaned there on purpose — in herdr_status, not closable from that session until the generic close (#37)", async (reason) => {
		fake = await startFakeHerdr();
		const { f } = await withDispatches(fake);
		await f.emit("session_shutdown", { reason });
		const other = inHerdr(fake, []); // a different session: no records of its own
		await other.emit("session_start");
		expect(other.sent).toEqual([]);
		const st = await other.tools.get("herdr_status")!.execute("c3", { lines: 0 });
		expect(st.content[0]?.text).toContain("● keep-uno pi");
		expect(st.content[0]?.text).toContain("● otro-dos pi");
		const closed = await other.tools.get("herdr_close")!.execute("c4", { targets: ["keep-uno"] });
		expect(closed.content[0]?.text).toBe("keep-uno no es un despacho de esta sesión (vivos: ninguno)");
		expect(closes(fake)).toEqual([]);
	});

	it("the five reasons pi 1.12.0 emits are all covered by name (the handler branches on exactly these)", () => {
		expect([...REASONS].sort()).toEqual(["fork", "new", "quit", "reload", "resume"]);
	});
});
