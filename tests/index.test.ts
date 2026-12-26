import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { NOTIFICATION_TYPE } from "../index.ts";
import { allConfigKeys } from "../src/config.ts";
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

export interface RegisteredCommand {
	name: string;
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
	getArgumentCompletions?: (argumentPrefix: string) => { value: string; label: string }[] | null;
}

/** Structural stand-in for the pi API surface this extension uses. */
function fakePi() {
	const tools = new Map<string, Registered>();
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, Handler>();
	const sent: { message: Sent; options: { triggerTurn?: boolean } | undefined }[] = [];
	const sendMessage = vi.fn((message: Sent, options?: { triggerTurn?: boolean }) => void sent.push({ message, options }));
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		registerCommand: (name: string, options: Omit<RegisteredCommand, "name">) => void commands.set(name, { name, ...options }),
		on: (event: string, handler: Handler) => void handlers.set(event, handler),
		sendMessage,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		commands,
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
const AGENT: Record<string, string> = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts") };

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
		expect([...f.commands.keys()]).toEqual(["herdr"]);
		expect(f.commands.get("herdr")?.description).toMatch(/herdr_dispatch/);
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
			"  worktree            false (builtin) · sin efecto hasta #38",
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
