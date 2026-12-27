import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { DISPATCH_NOTE_TYPE } from "../index.ts";
import { allConfigKeys } from "../src/config.ts";
import { HerdrUnavailableError } from "../src/errors.ts";
import type { AgentStatus } from "../src/herdr-types.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

import { fakePi, type Registered, type RegisteredCommand, type Sent } from "./fake-pi.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});
/** A temporary pi agent dir for every extension instance: the real user's config is never read by a test. */
const AGENT_DIR = mkdtempSync(join(tmpdir(), "herdr-index-"));
afterAll(() => rmSync(AGENT_DIR, { recursive: true, force: true }));

const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
const AGENT: Record<string, string> = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts") };

function inHerdr(server: FakeHerdr, branch: unknown[] = [], transport?: Transport) {
	const f = fakePi(branch);
	extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath }, cwd: "/tmp", ...AGENT, transport });
	return f;
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timeout waiting for the notifications");
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** The snapshot re-reads the lifecycle asked herdr for so far. */
const snapshotReads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
/** Every method the fake has answered, in order. */
const methods = (): string[] => fake!.requests.map((r) => r.method);
/** `setStatus`, then the feed's debounced re-read that takes it as the pane's baseline: an observable condition, never a fixed sleep. */
async function setStatusRead(paneId: string, status: AgentStatus): Promise<void> {
	const before = snapshotReads();
	fake!.setStatus(paneId, status);
	await until(() => snapshotReads() > before);
}
/** The panes the open subscriptions carry a status entry for. */
const subscribedPanes = () => fake!.subscriptions.flat().map((s) => s.pane_id);

// v1 (eleven) + herdr_layout (#57) + herdr_launch (#56) + herdr_delegate (#60), in registration order.
const TOOL_NAMES = ["herdr_status", "herdr_read", "herdr_dispatch", "herdr_close", "herdr_open", "herdr_layout", "herdr_launch", "herdr_delegate", "herdr_run", "herdr_keys", "herdr_send", "herdr_ask", "herdr_watch", "herdr_unwatch"];

describe("extension glue", () => {
	it("registers the fourteen tools with $id schemas and model-facing descriptions", () => {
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
		expect(Object.keys(dispatch.parameters.properties).sort()).toEqual(["appendSystemPrompt", "contextFiles", "cwd", "extensions", "keepOpen", "kind", "model", "name", "setupCommand", "skills", "task", "taskRef", "thinking", "tier", "topology", "worktree"]);
		expect(dispatch.description).toMatch(/`task` \(texto\) o `taskRef`/);
		expect(dispatch.description).toMatch(/llega como mensaje que dispara tu turno/);
		expect(dispatch.description).toMatch(/settled \(idle\|done\)/);
		expect(dispatch.description).toMatch(/keepOpen/);
		// worktree/setupCommand are not pi flags: they are not lumped with them, nor is setupCommand a /herdr key
		expect(dispatch.description).toMatch(/skills, extensions, contextFiles, appendSystemPrompt y tier\/model\/thinking \(con kind ≠ pi son error/);
		expect(dispatch.description).toMatch(/worktree\/setupCommand \(valen con cualquier kind/);
		expect(dispatch.description).not.toMatch(/worktree\/setupCommand y tier/);
		expect(dispatch.description).toMatch(/`\/herdr`/);
		const properties = dispatch.parameters.properties as Record<string, { description?: string; anyOf?: { const?: string; type?: string }[] }>;
		expect(properties.tier?.anyOf?.map((v) => v.const)).toEqual(["frontier", "standard", "fast"]);
		expect(properties.thinking?.anyOf?.map((v) => v.const)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(properties.skills?.anyOf?.map((v) => v.type)).toEqual(["boolean", "array"]);
		expect(properties.skills).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "array" }] });
		expect(properties.extensions?.description).toMatch(/integración de estado de herdr y esta misma extensión/);
		expect([...f.commands.keys()]).toEqual(["herdr"]);
		expect(f.commands.get("herdr")?.description).toMatch(/herdr_dispatch/);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/lanzados con herdr_dispatch/);
		expect(close.description).toMatch(/force:true/);
		expect(Object.keys(close.parameters.properties).sort()).toEqual(["force", "targets"]);
		const open = f.tools.get("herdr_open")!;
		expect(open.parameters.$id).toBe("HerdrOpenParams");
		expect(open.parameters.required).toBeUndefined();
		expect(open.description).toMatch(/sin robar el foco/);
		const layout = f.tools.get("herdr_layout")!;
		expect(layout.parameters.$id).toBe("HerdrLayoutParams");
		expect(layout.parameters.required).toEqual(["action"]);
		expect((layout.parameters.properties as Record<string, { anyOf?: { const?: string }[] }>).action?.anyOf?.map((v) => v.const)).toEqual([
			"move",
			"swap",
			"resize",
			"zoom",
			"split",
			"rename",
			"focus",
		]);
		expect(layout.description).toMatch(/tal como los imprime herdr_status/);
		expect(layout.description).toMatch(/Nunca cierra, reinicia ni interrumpe nada/);
		const run = f.tools.get("herdr_run")!;
		expect(run.parameters.$id).toBe("HerdrRunParams");
		expect(run.parameters.required).toEqual(["command"]);
		expect(run.description).toMatch(/TIMEOUT/);
		const keys = f.tools.get("herdr_keys")!;
		expect(keys.parameters.$id).toBe("HerdrKeysParams");
		expect(keys.parameters.required).toEqual(["target", "keys"]);
		expect(keys.description).toMatch(/ctrl\+c/);
		const send = f.tools.get("herdr_send")!;
		expect(send.parameters.$id).toBe("HerdrSendParams");
		expect(send.parameters.required).toEqual(["to", "text"]);
		expect(Object.keys(send.parameters.properties).sort()).toEqual(["interrupt", "text", "to"]);
		// The honest contract, in the description: not RPC, what a working receiver does, what interrupt really does (verified live).
		expect(send.description).toMatch(/SIN esperar respuesta/);
		expect(send.description).toMatch(/\[Mensaje de /);
		expect(send.description).toMatch(/sustituye la consigna/);
		expect(send.description).toMatch(/jamás se le envía esc/);
		expect(send.description).toMatch(/queda en el editor del receptor/);
		// Since the interrupt is a job nothing emits the receiver's `interrupted` state: the description must not promise it.
		expect(send.description).not.toMatch(/interrupted/);
		expect(send.description).toMatch(/`DELIVERED <r> <estado>`/);
		const ask = f.tools.get("herdr_ask")!;
		expect(ask.parameters.$id).toBe("HerdrAskParams");
		expect(ask.parameters.required).toEqual(["to", "text"]);
		expect(ask.parameters.properties.timeoutMs).toMatchObject({ minimum: 1, maximum: 300_000 });
		expect(ask.description).toMatch(/NO es RPC/);
		expect(ask.description).toMatch(/último turno/);
		expect(ask.description).toMatch(/se aceptan ambas/);
		expect(ask.description).toMatch(/corta cualquier interbloqueo/);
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
		expect(f.tools.size).toBe(TOOL_NAMES.length);
		await expect(f.tools.get("herdr_status")!.execute("c1", {})).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_read")!.execute("c2", { target: "alpha" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_dispatch")!.execute("c3", { task: "x y z" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_close")!.execute("c4", { targets: ["x"] })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_send")!.execute("c5", { to: "beta", text: "hola" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_ask")!.execute("c6", { to: "beta", text: "¿?" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_launch")!.execute("c7", { cwd: "/tmp" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		// shutdown without herdr: nothing to close, nothing thrown
		await f.emit("session_shutdown");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("herdr_send / herdr_ask through the glue: the framed text reaches the receiver, the answer is its turn; a blocked receiver is a job when pi-monitor is loaded, the recipe otherwise", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await f.emit("session_start");
		const sent = await f.tools.get("herdr_send")!.execute("s1", { to: "beta", text: "para cuando" });
		expect(sent.content).toEqual([{ type: "text", text: "Enviado a beta (w2:p1, idle): entregado — lo procesa como turno nuevo." }]);
		expect(sent.details).toMatchObject({ to: "beta", outcome: "delivered", target: "beta", paneId: "w2:p1", sent: "[Mensaje de alpha w1:p1] para cuando" });
		fake.setReads({
			...fake.reads(),
			"w2:p1": " [Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿2+2?\n 4\n ~/dev/nyx (main)\n ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •",
		});
		const asking = f.tools.get("herdr_ask")!.execute("a1", { to: "beta", text: "¿2+2?" });
		await until(() => fake!.requests.some((r) => r.method === "agent.prompt" && r.params.wait !== undefined));
		fake.setStatus("w2:p1", "working");
		fake.setStatus("w2:p1", "done");
		const answered = await asking;
		expect(answered.content).toEqual([{ type: "text", text: "Respuesta de beta (w2:p1, done):\n\n4" }]);
		expect(answered.details).toMatchObject({ to: "beta", outcome: "answered", state: "done", answer: "4" });
		// A blocked receiver takes nothing now (#63): without pi-monitor nothing is started and the answer is the recipe.
		fake.setStatus("w2:p1", "blocked");
		const notQueued = await f.tools.get("herdr_send")!.execute("s2", { to: "beta", text: "cuando puedas" });
		expect(notQueued.details).toMatchObject({ outcome: "not-queued" });
		expect(notQueued.content[0]?.text).toMatch(/pi-monitor no está cargado en este pi.*herdr agent wait w2:p1 --until working --until idle --until done && herdr agent prompt w2:p1 <texto>/);
		// With pi-monitor, the nested `monitor` call starts the queued send as a job and the answer carries its task id.
		const started: { description: string; persistent: boolean }[] = [];
		const ctx = { tools: [{ name: "monitor" }], executeTool: async (_name: string, args: { description: string; persistent: boolean }) => (started.push(args), { result: { content: [{ type: "text", text: "started" }], details: { taskId: "mon-3" } } }) };
		const queued = await f.tools.get("herdr_send")!.execute("s3", { to: "beta", text: "cuando puedas" }, undefined, undefined, ctx);
		expect(queued.details).toMatchObject({ outcome: "queued", taskId: "mon-3" });
		expect(queued.content[0]?.text).toMatch(/en cola — está blocked.*el job mon-3 lo entrega/);
		expect(started).toHaveLength(1);
		expect(started[0]).toMatchObject({ description: "herdr_send → beta (w2:p1)", persistent: true });
		fake.setStatus("w2:p1", "working");
		await until(() => fake!.requests.filter((r) => r.method === "agent.prompt").length >= 2); // the lifecycle's watch of a blocked pane read the status: nothing was prompted by the tool
	});

	it("herdr_send `interrupt: true` on a dispatched working agent without pi-monitor: steering and no esc (the ⚠ says why), the dispatch stays live and settles with the ordinary note", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await f.emit("session_start");
		const dispatched = await f.tools.get("herdr_dispatch")!.execute("d1", { task: "responde solo OK", name: "t-int", keepOpen: true });
		const paneId = String((dispatched.details as { paneId: string }).paneId);
		await until(() => fake!.subscriptions.some((s) => s.some((x) => x.type === "pane.agent_status_changed" && x.pane_id === paneId))); // the lifecycle baselined the new pane (its subscription is up)
		const reads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
		const before = reads();
		fake.setStatus(paneId, "working");
		await until(() => reads() > before); // the debounced snapshot read that takes `working` as the baseline
		const sent = await f.tools.get("herdr_send")!.execute("s1", { to: "t-int", text: "cambio de plan", interrupt: true });
		expect(sent.details).toMatchObject({ outcome: "delivered", target: "t-int", paneId });
		expect(sent.content[0]?.text).toMatch(/^Enviado a t-int \([^)]+, working\): entregado — entra como steering: .*⚠ interrupt sin job: el mensaje entró como steering y no se aborta nada .*herdr pane send-keys \S+ esc && sleep 5 && herdr agent wait \S+ --until idle --until done && herdr pane send-keys \S+ enter\.$/);
		expect(sent.content[0]?.text).not.toContain("send-text"); // the text is already in: the recipe never types it again
		expect(fake.requests.filter((r) => r.method === "agent.send_keys")).toEqual([]); // no esc without the job: nothing is aborted, so nothing waits for an `enter`
		const beforeNote = f.sent.length;
		fake.setStatus(paneId, "done");
		await until(() => f.sent.length > beforeNote);
		const { message, options } = f.sent[beforeNote]!;
		expect(message.customType).toBe(DISPATCH_NOTE_TYPE);
		expect(message.content).toMatch(/^\[t-int\] settled \(done\)/);
		expect(options?.triggerTurn).toBe(true);
		expect(fake.requests.filter((r) => r.method === "agent.send_keys")).toEqual([]);
	});

	it("protocol mismatch at startup → one warning naming both protocols, no subscription attempted", async () => {
		fake = await startFakeHerdr({ protocol: 21 });
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await f.emit("session_start");
		expect(f.sendMessage).toHaveBeenCalledTimes(1);
		expect(f.sent[0]?.message.content).toBe("herdr-tools: sin herdr (protocolo 21 ≠ 22) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_delegate, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error.");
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
		expect(f.sent.map((s) => s.message.content)).toEqual(["herdr-tools: sin herdr (socket inaccesible — ENOENT) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_delegate, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error."]);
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

	it("the feed is re-armed after herdr_close too (spec §6.2): idle after a herdr-less start → the close subscribes", async () => {
		fake = await startFakeHerdr();
		let down = true;
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport, ...AGENT });
		await f.emit("session_start");
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false); // idle: herdr was not there
		down = false;
		const closed = await f.tools.get("herdr_close")!.execute("c1", { targets: ["ghost"] });
		expect(closed.content[0]?.text).toContain("ghost"); // the result stands
		expect(fake.requests.filter((r) => r.method === "events.subscribe")).toHaveLength(1);
		expect(fake.subscriptions).toHaveLength(1);
		expect(f.sent).toHaveLength(1); // only the herdr-less notice: a re-arm that works says nothing
	});

	it("a tool call that FAILS does not re-arm the feed: the next one that works does", async () => {
		fake = await startFakeHerdr();
		let down = true;
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport, ...AGENT });
		await f.emit("session_start");
		down = false;
		await expect(f.tools.get("herdr_read")!.execute("c1", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost"/);
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		expect(f.sent).toHaveLength(1);
		const st = await f.tools.get("herdr_status")!.execute("c2", { lines: 0 });
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		expect(fake.requests.filter((r) => r.method === "events.subscribe")).toHaveLength(1);
		expect(f.sent).toHaveLength(1);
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
	it("herdr_launch through the glue: a workspace of its own, the agent working, details carry the ids; herdr_status hints it; herdr_close closes it by name", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const tool = f.tools.get("herdr_launch")!;
		expect(tool.parameters.$id).toBe("HerdrLaunchParams");
		expect(tool.parameters.required).toBeUndefined();
		expect(tool.description).toMatch(/workspace/);
		const result = await tool.execute("call-1", { task: "responde solo OK", cwd: "/tmp" });
		const text = (result.content as { text: string }[])[0]!.text;
		expect(text).toMatch(/^Lanzado responde-solo en w\d+:p\d+ \(workspace \w+ "responde-solo"/);
		// #59: /tmp is not a git repo (the real git runner says so through the glue) → a normal launch, said in the note.
		expect(result.details).toEqual({ name: "responde-solo", paneId: expect.stringMatching(/^w\d+:p\d+$/), tabId: expect.stringMatching(/^w\d+:t\d+$/), workspaceId: expect.stringMatching(/^w\d+$/), cwd: "/tmp", blocked: false, note: "/tmp no está en un repo git: lanzamiento normal sin worktree" });
		expect(methods()).toContain("agent.prompt");
		// Nothing waits and nothing follows it: no agent.wait, no subscription for it.
		expect(methods()).not.toContain("agent.wait");
		const status = await f.tools.get("herdr_status")!.execute("call-2", { scope: (result.details as { paneId: string }).paneId, lines: 0 });
		expect((status.content as { text: string }[])[0]!.text).toContain("(lanzado por esta sesión)");
		const closed = await f.tools.get("herdr_close")!.execute("call-3", { targets: [(result.details as { name: string }).name] });
		expect((closed.content as { text: string }[])[0]!.text).toBe(`responde-solo cerrado (workspace ${(result.details as { workspaceId: string }).workspaceId})`);
		expect(fake!.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: (result.details as { workspaceId: string }).workspaceId }]);
	});

	it("tracer bullet: herdr_dispatch in a tab → settled notification with triggerTurn, tab auto-closed; details carry the ids", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const res = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "responde solo OK" });
		const paneId = String((res.details as { paneId: string }).paneId);
		expect(res.content[0]?.text).toMatch(new RegExp(`^Despachado responde-solo en ${paneId.replace(":", "\\:")} \\(task hd-1 · tab w1:t2\\)\\. Recibirás el resultado como evento; sigue con tu trabajo\\.$`));
		expect(res.details).toEqual({ agent: "responde-solo", taskId: "hd-1", paneId: "w1:p3", tabId: "w1:t2", workspaceId: "w1", keepOpen: false, initialBlocked: false });
		expect(f.sendMessage).not.toHaveBeenCalled(); // nothing yet: the result is a notification, not the reply

		await setStatusRead("w1:p3", "working");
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
		// both panes are followed: the rebuilt subscription carries their status entries
		await until(() => [aDetails.paneId, bDetails.paneId].every((id) => subscribedPanes().includes(id)));

		await setStatusRead(aDetails.paneId, "working");
		fake.setStatus(aDetails.paneId, "done");
		await until(() => f.sent.length === 1);
		expect(f.sent[0]?.message.content).toBe("[keep-uno] settled (done)\n\nOK\n\n(keepOpen: el pane queda abierto — para otra ronda usa herdr_send y recibirás otro settled; ciérralo con herdr_close)");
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

	it("session_shutdown (#38): a worktree dispatch whose worktree is KEPT (dirty) is closed and its notes are not lost — one visible warning names the kept worktrees and why", async () => {
		const base = mkdtempSync(join(tmpdir(), "herdr-idx-wt-"));
		const repo = join(base, "repo");
		mkdirSync(repo);
		writeFileSync(join(repo, "README.md"), "repo de prueba\n");
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
		execFileSync("git", ["add", "-A"], { cwd: repo });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
		try {
			fake = await startFakeHerdr({ worktreesOnDisk: true });
			const f = inHerdr(fake);
			await f.emit("session_start");
			const res = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "trabajo sucio", name: "wt-sucio", cwd: repo, worktree: true, setupCommand: "none" });
			const dir = join(base, ".hd-worktrees", "wt-sucio");
			expect(existsSync(dir)).toBe(true);
			writeFileSync(join(dir, "wip.txt"), "a medias\n");
			await f.emit("session_shutdown");
			// closed (its workspace is gone, the record is closed) — and what became of the worktree is said, not swallowed
			expect(fake.requests.filter((r) => r.method === "workspace.close").map((r) => r.params)).toEqual([{ workspace_id: (res.details as { workspaceId: string }).workspaceId }]);
			expect(fake.requests.some((r) => r.method === "worktree.remove")).toBe(false);
			expect(existsSync(join(dir, "wip.txt"))).toBe(true);
			expect(f.sent).toHaveLength(1);
			expect(f.sent[0]?.message.content).toBe(`herdr-tools: worktrees conservados al cerrar — wt-sucio: worktree ${dir} conservado: tiene cambios sin commitear (dirty: ?? wip.txt) — revisalos a mano`);
			expect(f.sent[0]?.options?.triggerTurn).not.toBe(true);
			// a second shutdown finds nothing live: nothing more to say
			await f.emit("session_shutdown");
			expect(f.sent).toHaveLength(1);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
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
		// #37: another session's dispatch is "not created by this session" — refused without force, naming what lives there.
		expect(closed.content[0]?.text).toMatch(/^keep-uno NO cerrado — no lo creó esta sesión .*y hay vivo ahí: keep-uno \([^)]*\); usa force:true para cerrarlo igual$/);
		expect(closes(fake)).toEqual([]);
	});

	it("the five reasons pi 1.12.0 emits are all covered by name (the handler branches on exactly these)", () => {
		expect([...REASONS].sort()).toEqual(["fork", "new", "quit", "reload", "resume"]);
	});
});

describe("extension glue: /herdr (config defaults)", () => {
	const CONFIG_PATH = join(AGENT_DIR, "extensions-config", "herdr-tools.json");
	afterEach(() => rmSync(join(AGENT_DIR, "extensions-config"), { recursive: true, force: true }));

	/** A temporary `$HOME` with one Agent Skill: the completions never read the real `~/.agents/skills`. */
	const HOME = mkdtempSync(join(tmpdir(), "herdr-index-home-"));
	mkdirSync(join(HOME, ".agents", "skills", "triage"), { recursive: true });
	writeFileSync(join(HOME, ".agents", "skills", "triage", "SKILL.md"), "---\nname: triage\n---\n");
	afterAll(() => rmSync(HOME, { recursive: true, force: true }));
	/** One installed extension in the temporary agent dir, for the completions of `extensions`. */
	mkdirSync(join(AGENT_DIR, "extensions"), { recursive: true });
	writeFileSync(join(AGENT_DIR, "extensions", "loc.ts"), "// loc\n");

	/** Runs `/herdr <args>` against a fresh extension instance and returns what it notified. */
	async function herdr(args: string, env: Record<string, string> = {}, agent: Record<string, string> = AGENT): Promise<{ notices: [string, string][]; f: ReturnType<typeof fakePi> }> {
		const f = fakePi();
		extension(f.pi, { env: { HOME, ...env }, ...agent });
		const notices: [string, string][] = [];
		await f.commands.get("herdr")!.handler(args, { ui: { notify: (message: string, type: string) => notices.push([type, message]) } });
		return { notices, f };
	}

	/** `/herdr` against an extension built with extra inject seams (the handler is invoked the way pi does). */
	async function herdrWith(inject: Record<string, string>, args: string): Promise<[string, string][]> {
		return (await herdr(args, {}, { ...AGENT, ...inject })).notices;
	}

	it("/herdr sin args → la config efectiva con su origen, el path del fichero y los comandos (notify info)", async () => {
		const { notices } = await herdr("");
		expect(notices).toHaveLength(1);
		const [type, text] = notices[0]!;
		expect(type).toBe("info");
		expect(text.split("\n")).toEqual([
			"herdr-tools — defaults de herdr_dispatch (param de la tool > config > builtin):",
			"  skills              false (builtin)",
			"  extensions          false (builtin)",
			"  topology            tab (builtin)",
			"  kind                pi (builtin)",
			"  keepOpen            false (builtin)",
			"  worktree            false (builtin)",
			"  contextFiles        false (builtin)",
			"  appendSystemPrompt  (ausente) (builtin)",
			"  tiers.frontier      model (ausente) (builtin) · thinking high (builtin)",
			"  tiers.standard      model (ausente) (builtin) · thinking (ausente) (builtin)",
			"  tiers.fast          model (ausente) (builtin) · thinking low (builtin)",
			"",
			`  fichero             ${CONFIG_PATH}`,
			"",
			"Comandos:",
			"  /herdr config <key> <valor>    e.g. /herdr config topology pane · /herdr config skills a,b · /herdr config tiers.fast.model provider/id",
			"  /herdr config reset [key]      vuelve a builtin (todo, si no hay key)",
		]);
	});

	it("fijar una key válida → persistida en el fichero y el SIGUIENTE despacho la usa (topology pane → pane.split); un topology explícito gana", async () => {
		const set = await herdr("config topology pane");
		expect(set.notices).toEqual([["info", "herdr-tools: topology = pane (config) — afecta al siguiente despacho"]]);
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ topology: "pane" });
		// the same session sees it right away: the config is read on every dispatch
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const result = await f.tools.get("herdr_dispatch")!.execute("c1", { task: "uno dos tres" });
		expect(fake.requests.find((r) => r.method === "pane.split")?.params).toEqual({ direction: "right", cwd: "/tmp", target_pane_id: "w1:p1", focus: false });
		expect(fake.requests.some((r) => r.method === "tab.create")).toBe(false);
		expect((result.details as { tabId: string }).tabId).toBe("w1:t1");
		const explicit = await f.tools.get("herdr_dispatch")!.execute("c2", { task: "cuatro cinco seis", topology: "tab" });
		expect((explicit.details as { tabId: string }).tabId).toBe("w1:t2");
		const shown = await herdr("");
		expect(shown.notices[0]?.[1]).toContain("  topology            pane (config)");
		await f.emit("session_shutdown");
	});

	it("key anidada (tiers.fast.model) → escrita como objeto y usada por tier fast; una lista (skills a,b) → array", async () => {
		await herdr("config tiers.fast.model zai/glm-5.3-flash");
		await herdr("config skills triage, writing-specs");
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ tiers: { fast: { model: "zai/glm-5.3-flash" } }, skills: ["triage", "writing-specs"] });
		const shown = await herdr("");
		expect(shown.notices[0]?.[1]).toContain("  tiers.fast          model zai/glm-5.3-flash (config) · thinking low (builtin)");
		expect(shown.notices[0]?.[1]).toContain("  skills              [triage, writing-specs] (config)");
	});

	it("key inválida → error con las válidas; valor inválido → error con las opciones; falta el valor → error con las opciones; nada escrito", async () => {
		const badKey = await herdr("config backend herdr");
		expect(badKey.notices).toEqual([["error", `herdr-tools: key desconocida "backend" (${allConfigKeys().join(", ")})`]]);
		const badValue = await herdr("config topology window");
		expect(badValue.notices).toEqual([["error", "herdr-tools: valor \"window\" no válido para topology — debe ser uno de tab|pane|workspace"]]);
		const noValue = await herdr("config keepOpen");
		expect(noValue.notices).toEqual([["error", "herdr-tools: falta el valor de keepOpen — true | false"]]);
		const badSub = await herdr("reset topology");
		expect(badSub.notices).toEqual([["error", 'herdr-tools: subcomando desconocido "reset" (config)']]);
		const badTierKey = await herdr("config tiers.turbo.model x");
		expect(badTierKey.notices[0]?.[1]).toMatch(/^herdr-tools: key desconocida "tiers\.turbo\.model" \(/);
		expect(existsSync(CONFIG_PATH)).toBe(false); // nothing was written
	});

	it("reset con key → solo esa key vuelve a builtin; reset sin key → fichero vaciado (todo builtin)", async () => {
		await herdr("config topology pane");
		await herdr("config keepOpen true");
		await herdr("config tiers.fast.thinking off");
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ topology: "pane", keepOpen: true, tiers: { fast: { thinking: "off" } } });
		const resetOne = await herdr("config reset topology");
		expect(resetOne.notices).toEqual([["info", "herdr-tools: topology vuelto a builtin — afecta al siguiente despacho"]]);
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ keepOpen: true, tiers: { fast: { thinking: "off" } } });
		const resetLeaf = await herdr("config reset tiers.fast.thinking");
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ keepOpen: true }); // the empty fast/tiers objects are pruned
		const resetAll = await herdr("config reset");
		expect(resetAll.notices).toEqual([["info", "herdr-tools: config vaciada (todo builtin) — afecta al siguiente despacho"]]);
		expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({});
		const shown = await herdr("");
		expect(shown.notices[0]?.[1]).toContain("  topology            tab (builtin)");
	});

	it("config con problemas: aviso visible UNA vez por sesión (sin turno), al arrancar; un despacho posterior no lo repite; la config rota se ignora", async () => {
		mkdirSync(join(AGENT_DIR, "extensions-config"), { recursive: true });
		writeFileSync(CONFIG_PATH, JSON.stringify({ topology: "pane", backend: "auto" }));
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		expect(f.sent.map((s) => s.message.content)).toEqual(["herdr-tools: config con problemas — backend: clave desconocida — se ignora"]);
		expect(f.sent[0]?.message.display).toBe(true);
		expect(f.sent[0]?.options?.triggerTurn).not.toBe(true);
		await f.tools.get("herdr_dispatch")!.execute("c1", { task: "uno dos tres" });
		expect(fake.requests.some((r) => r.method === "pane.split")).toBe(true); // the valid key applies
		expect(f.sent).toHaveLength(1); // not repeated
		await f.emit("session_shutdown");
	});

	it("escritura imposible (directorio solo lectura) → error §10 desde el comando en set y en reset, sin excepción cruda; el fichero no cambia", async () => {
		const dir = mkdtempSync(join(tmpdir(), "herdr-index-ro-"));
		const configDir = join(dir, "extensions-config");
		mkdirSync(configDir, { recursive: true });
		const file = join(configDir, "herdr-tools.json");
		writeFileSync(file, JSON.stringify({ topology: "workspace" }));
		chmodSync(configDir, 0o500); // a non-root user (the one running pi) cannot create the tmp file
		const seams = { agentDir: dir, selfExtension: join(dir, "nowhere", "index.ts") };
		try {
			const noWrite = /^herdr-tools: no se pudo escribir .*herdr-tools\.json — EACCES: permission denied, open '.*\.tmp'$/;
			for (const args of ["config topology pane", "config reset topology", "config reset"]) {
				const notices = await herdrWith(seams, args);
				expect(notices, args).toHaveLength(1);
				expect(notices[0]?.[0], args).toBe("error");
				expect(notices[0]?.[1], args).toMatch(noWrite);
			}
		} finally {
			chmodSync(configDir, 0o700);
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ topology: "workspace" }); // untouched
			expect(readdirSync(configDir)).toEqual(["herdr-tools.json"]); // no tmp left behind
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("completions cableadas: subcomando, keys, reset, valores (topology / kind / thinking y los nombres instalados en el agentDir y el HOME del test)", () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME }, ...AGENT });
		const complete = (prefix: string) => f.commands.get("herdr")!.getArgumentCompletions!(prefix)?.map((c) => c.value) ?? null;
		expect(complete("")).toEqual(["config "]);
		expect(complete("config ")).toEqual(expect.arrayContaining(["reset ", "topology ", "tiers.fast.model "]));
		expect(complete("config topology ")).toEqual(["tab", "pane", "workspace"]);
		expect(complete("config kind ")).toEqual(["pi", "claude", "codex", "gemini", "cursor"]);
		expect(complete("config tiers.fast.thinking ")).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(complete("config skills ")).toEqual(["true", "false", "triage"]);
		expect(complete("config skills t")).toEqual(["true", "triage"]);
		expect(complete("config skills tri")).toEqual(["triage"]);
		expect(complete("config extensions ")).toEqual(["true", "false", "loc"]);
		expect(complete("config reset ")).toEqual(allConfigKeys());
		expect(complete("config reset topology ")).toBeNull();
	});
});

describe("herdr_delegate: registration and the monitor seam", () => {
	/** What a tool handler sees of pi when pi-monitor is loaded: `ctx.tools` names it, `ctx.executeTool` starts the job. */
	/** pi calls a tool's execute with the context as 5th argument. */
	const run = async (tool: Registered, id: string, params: unknown, ctx: unknown) => await tool.execute(id, params, undefined, undefined, ctx);
	/** pi-monitor loaded in this pi (or not): `ctx.tools` names it, `ctx.executeTool` starts the job. */
	function monitorCtx({ loaded = true }: { loaded?: boolean } = {}) {
		const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
		return {
			calls,
			ctx: {
				tools: loaded ? [{ name: "monitor" }, { name: "bash" }] : [{ name: "bash" }],
				executeTool: async (name: string, args: unknown) => {
					calls.push({ name, args: args as Record<string, unknown> });
					return { isError: false, toolCall: { type: "toolCall", id: "call-1/1", name, arguments: args }, result: { content: [{ type: "text", text: `Started mon-${calls.length}` }], details: { taskId: `mon-${calls.length}` } }, durationMs: 1 };
				},
			},
		};
	}

	it("schema: $id HerdrDelegateParams, tasks required (minItems 1); keep and timeoutMinutes at the top level AND per item (#61)", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const tool = f.tools.get("herdr_delegate")!;
		expect(tool.parameters.$id).toBe("HerdrDelegateParams");
		expect(tool.parameters.required).toEqual(["tasks"]);
		// The job's params: a default of the batch and a per-item override; neither is required.
		const top = tool.parameters.properties ?? {};
		expect(top.keep).toMatchObject({ type: "boolean" });
		expect(top.timeoutMinutes).toMatchObject({ type: "number", exclusiveMinimum: 0 });
		const item = (tool.parameters.properties?.tasks as { items: { properties: Record<string, unknown> } }).items.properties;
		expect(item.keep).toMatchObject({ type: "boolean" });
		expect(item.timeoutMinutes).toMatchObject({ type: "number", exclusiveMinimum: 0 });
		// `name` is per item only: not a default of the batch, present on each item.
		expect(Object.keys(top)).not.toContain("name");
		expect(Object.keys(item)).toContain("name");
		expect(tool.parameters.properties?.tasks).toMatchObject({ minItems: 1 });
		expect(tool.description).toMatch(/pi-monitor/);
		expect(tool.description).toMatch(/KEPT/);
		expect(tool.description).toMatch(/TIMEOUT/);
	});

	it("tracer bullet: two items → two nested monitor calls with the settle jobs, two entries with taskIds in details; the tool never prompts", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const { content, details } = await run(f.tools.get("herdr_delegate")!, "call-1", { tasks: [{ task: "say READY-1 and stop" }, { task: "say READY-2 and stop" }] }, m.ctx);
		const entries = (details as { entries: Array<{ index: number; name?: string; taskId?: string; error?: string }> }).entries;
		expect(entries.map((e) => [e.index, e.name, e.taskId, e.error])).toEqual([[0, "say-ready-stop", "mon-1", undefined], [1, "say-ready-stop-2", "mon-2", undefined]]);
		expect(m.calls.map((c) => c.name)).toEqual(["monitor", "monitor"]);
		expect(m.calls[0]!.args).toMatchObject({ description: "herdr_delegate say-ready-stop (/tmp)", persistent: true, untilExit: true, ttl_ms: 604_800_000 });
		expect(m.calls[0]!.args?.command).toMatch(/^set -u\n/);
		expect(methods()).not.toContain("agent.prompt");
		expect(content[0]!.text).toContain("2 de 2 encargos en marcha");
		// herdr_status marks them as launched by this session until the jobs close their tabs.
		const status = await f.tools.get("herdr_status")!.execute("call-2", { lines: 0 });
		expect((status.content as { text: string }[])[0]!.text).toContain("(lanzado por esta sesión)");
	});

	it("without pi-monitor: no nested call, nothing launched, every entry carries the install line", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx({ loaded: false });
		const { details } = await run(f.tools.get("herdr_delegate")!, "call-1", { tasks: [{ task: "one" }] }, m.ctx);
		const entries = (details as { entries: Array<{ index: number; error?: string }> }).entries;
		expect(entries).toHaveLength(1);
		expect(entries[0]!.error).toContain("pi install git:github.com/kcurtet/pi-monitor");
		expect(m.calls).toEqual([]);
		expect(methods()).toEqual(["ping", "events.subscribe"]);
	});

	it("an empty tasks array is refused by the schema before the handler runs", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const tool = f.tools.get("herdr_delegate")!;
		// The typebox schema itself: tasks must have at least one item.
		const { Value } = await import("typebox/value");
		expect(Value.Check(tool.parameters, { tasks: [] })).toBe(false);
		expect(Value.Check(tool.parameters, { tasks: [{ task: "x" }] })).toBe(true);
	});
});
