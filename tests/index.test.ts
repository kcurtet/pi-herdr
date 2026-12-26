import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { NOTIFICATION_TYPE } from "../index.ts";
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

/** Structural stand-in for the pi API surface this extension uses. */
function fakePi() {
	const tools = new Map<string, Registered>();
	const handlers = new Map<string, Handler>();
	const sent: { message: Sent; options: { triggerTurn?: boolean } | undefined }[] = [];
	const sendMessage = vi.fn((message: Sent, options?: { triggerTurn?: boolean }) => void sent.push({ message, options }));
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		on: (event: string, handler: Handler) => void handlers.set(event, handler),
		sendMessage,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		sent,
		sendMessage,
		async emit(event: "session_start" | "session_shutdown"): Promise<void> {
			const h = handlers.get(event);
			if (!h) throw new Error(`${event} handler not registered`);
			await h({}, {});
		},
	};
}

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});
/** A temporary pi agent dir for every extension instance: the real user's config is never read by a test. */
const AGENT_DIR = mkdtempSync(join(tmpdir(), "herdr-index-"));
afterAll(() => rmSync(AGENT_DIR, { recursive: true, force: true }));

const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
const AGENT = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts") };

function inHerdr(server: FakeHerdr) {
	const f = fakePi();
	extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath }, cwd: "/tmp", ...AGENT });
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
		extension(f.pi, { env: {}, ...AGENT });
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
		expect(Object.keys(dispatch.parameters.properties).sort()).toEqual(["appendSystemPrompt", "contextFiles", "cwd", "extensions", "keepOpen", "kind", "model", "name", "skills", "task", "taskRef", "thinking", "tier", "topology"]);
		expect(dispatch.description).toMatch(/`task` \(texto\) o `taskRef`/);
		expect(dispatch.description).toMatch(/llega como mensaje que dispara tu turno/);
		expect(dispatch.description).toMatch(/settled \(idle\|done\)/);
		expect(dispatch.description).toMatch(/keepOpen/);
		expect(dispatch.description).toMatch(/skills, extensions, contextFiles, appendSystemPrompt y tier\/model\/thinking/);
		expect(dispatch.description).toMatch(/`\/herdr`/);
		const properties = dispatch.parameters.properties as Record<string, { description?: string; anyOf?: { const?: string; type?: string }[] }>;
		expect(properties.tier?.anyOf?.map((v) => v.const)).toEqual(["frontier", "standard", "fast"]);
		expect(properties.thinking?.anyOf?.map((v) => v.const)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(properties.skills?.anyOf?.map((v) => v.type)).toEqual(["boolean", "array"]);
		expect(properties.skills).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "array" }] });
		expect(properties.extensions?.description).toMatch(/integración de estado de herdr y esta misma extensión/);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/despachos de esta sesión/);
	});

	it("sin HERDR_ENV: session_start warns once (visible, no triggerTurn); tools still registered; calling them fails with the clear error", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" }, ...AGENT });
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
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		expect(f.sent[0]?.message.content).toBe("herdr-tools: sin herdr (protocolo 21 ≠ 22) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch y herdr_unwatch devolverán este error.");
		expect(fake.requests.map((r) => r.method)).toEqual(["ping"]);
	});

	it("malformed pong at session_start → visible error notice (not swallowed), no triggerTurn", async () => {
		fake = await startFakeHerdr();
		fake.on("ping", () => ({ result: { type: "pong", version: "0.9.5" } }));
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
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
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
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
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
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
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport, ...AGENT });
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
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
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
		expect(f.sent[0]?.message).toEqual({ customType: NOTIFICATION_TYPE, content: "[responde-solo] settled (done)\n\nOK", display: true, details: { agent: "responde-solo", kind: "settled", state: "done", keepOpen: false } });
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
