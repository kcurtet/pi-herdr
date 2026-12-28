import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index.ts";
import { HerdrUnavailableError } from "../src/errors.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

import { fakePi, type Registered } from "./fake-pi.ts";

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

function inHerdr(server: FakeHerdr, transport?: Transport) {
	const f = fakePi();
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

/** Every method the fake has answered, in order. */
const methods = (): string[] => fake!.requests.map((r) => r.method);
/** Everything under a directory, recursively, sorted: what «nothing written» is asserted against. */
const tree = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
/** The text of a tool's reply. */
const text = (res: { content: { text: string }[] }): string => res.content[0]!.text;
/** Every hint of «this session made it» that `herdr_status` can print. */
const HINTS = /lanzado por esta sesión|abierto por esta sesión|run de esta sesión|vigilado/;

/** A fresh pi agent dir with what v1 left behind: the config file at its old path, holding keys that would be warned about if anything read them (#65: nothing does). */
function agentDirWithOldConfig(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-stateless-"));
	mkdirSync(join(dir, "extensions-config"));
	writeFileSync(join(dir, "extensions-config", "herdr-tools.json"), JSON.stringify({ topology: "pane", keepOpen: true, worktree: true, tiers: { frontier: { model: "someone/model" } }, "legacy-key": 1 }));
	return dir;
}

// v2 (#65): the stateless tools — v1's nine stateless ones + herdr_layout (#57) + herdr_launch (#56) + herdr_agent (#93) + herdr_delegate (#60) + the v2 herdr_watch (#62), in registration order.
const TOOL_NAMES = ["herdr_status", "herdr_read", "herdr_close", "herdr_open", "herdr_layout", "herdr_launch", "herdr_agent", "herdr_delegate", "herdr_run", "herdr_keys", "herdr_send", "herdr_ask", "herdr_watch"];

describe("the tool list (#65): stateless", () => {
	it("loads with the thirteen tools and nothing else: no herdr_dispatch / herdr_unwatch, no /herdr command, no session handler, no message, nothing read or written under the agent dir — an old config file is ignored", () => {
		const agentDir = agentDirWithOldConfig();
		try {
			const before = tree(agentDir);
			const f = fakePi();
			extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: "/nonexistent/herdr.sock" }, cwd: "/tmp", agentDir, selfExtension: join(agentDir, "nowhere", "index.ts") });
			expect([...f.tools.keys()]).toEqual(TOOL_NAMES);
			expect(f.tools.has("herdr_dispatch")).toBe(false);
			expect(f.tools.has("herdr_unwatch")).toBe(false);
			expect(f.commands.size).toBe(0);
			// Nothing re-arms at session_start (#65): there is no handler for either event, so neither can be emitted.
			expect([...f.handlers.keys()]).toEqual([]);
			expect(f.sendMessage).not.toHaveBeenCalled();
			expect(f.appendEntry).not.toHaveBeenCalled();
			expect(tree(agentDir)).toEqual(before);
			// The file is still there, untouched: ignored, not migrated, not deleted.
			expect(before).toEqual(["extensions-config", "extensions-config/herdr-tools.json"]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("a launch writes nothing under the agent dir and appends nothing to the session; its hints are memory only — a restart starts empty and closes nothing of the previous session without force", async () => {
		fake = await startFakeHerdr();
		const agentDir = agentDirWithOldConfig();
		try {
			const before = tree(agentDir);
			const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
			const agent = { cwd: "/tmp", agentDir, selfExtension: join(agentDir, "nowhere", "index.ts") };
			const first = fakePi();
			extension(first.pi, { env, ...agent });
			const launched = await first.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp" });
			const name = (launched.details as { name: string }).name;
			expect(tree(agentDir)).toEqual(before);
			expect(first.appendEntry).not.toHaveBeenCalled();
			expect(text(await first.tools.get("herdr_status")!.execute("s1", { lines: 0 }))).toMatch(HINTS);
			// The restart: a new extension over the same agent dir and the same herdr knows nothing of it.
			const again = fakePi();
			extension(again.pi, { env, ...agent });
			const status = await again.tools.get("herdr_status")!.execute("s2", { lines: 0 });
			expect(text(status)).toContain(`● ${name} `);
			expect(text(status)).not.toMatch(HINTS);
			expect(tree(agentDir)).toEqual(before);
			const closed = await again.tools.get("herdr_close")!.execute("c1", { targets: [name] });
			expect(text(closed)).toMatch(/^[\w-]+ NO cerrado — no lo creó esta sesión /);
			expect(fake.requests.filter((r) => r.method === "workspace.close")).toEqual([]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});

describe("extension glue", () => {
	it("registers the thirteen tools with $id schemas and model-facing descriptions", () => {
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
		// The shared agent params, as the launch and every delegate item take them: the builtin tiers, never a config file.
		const launch = f.tools.get("herdr_launch")!;
		expect(launch.parameters.$id).toBe("HerdrLaunchParams");
		expect(launch.parameters.required).toBeUndefined();
		expect(launch.description).toMatch(/no persiste nada/);
		const properties = launch.parameters.properties as Record<string, { description?: string; anyOf?: { const?: string; type?: string }[] }>;
		expect(properties.tier?.anyOf?.map((v) => v.const)).toEqual(["frontier", "standard", "fast"]);
		expect(properties.thinking?.anyOf?.map((v) => v.const)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(properties.skills).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "array" }] });
		expect(properties.extensions?.description).toMatch(/integración de estado de herdr y esta misma extensión/);
		// #65: no config file and no `/herdr` command left in the model-facing text.
		expect(JSON.stringify(launch.parameters)).not.toMatch(/herdr-tools\.json|`\/herdr`/);
		// herdr_agent (#93): the preset is the one required field; what it may pass on top is little.
		const agentTool = f.tools.get("herdr_agent")!;
		expect(agentTool.parameters.$id).toBe("HerdrAgentParams");
		expect(agentTool.parameters.required).toEqual(["preset"]);
		expect(Object.keys(agentTool.parameters.properties)).toEqual(["preset", "task", "taskRef", "cwd", "name", "worktree", "timeout"]);
		expect(agentTool.description).toMatch(/presets\.json/);
		expect(agentTool.description).toMatch(/sin reload/);
		expect(agentTool.description).toMatch(/idle/);
		expect(JSON.stringify([...f.tools.values()].map((t) => t.description))).not.toMatch(/herdr-tools\.json|`\/herdr`|herdr_dispatch|herdr_unwatch/);
		expect(f.commands.size).toBe(0);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/lanzados con herdr_launch/);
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

	it("sin HERDR_ENV: nothing at start (no handler, no message); the tools are registered all the same and calling them fails with the clear error", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" }, ...AGENT });
		expect([...f.handlers.keys()]).toEqual([]);
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.tools.size).toBe(TOOL_NAMES.length);
		await expect(f.tools.get("herdr_status")!.execute("c1", {})).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_read")!.execute("c2", { target: "alpha" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_close")!.execute("c4", { targets: ["x"] })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_send")!.execute("c5", { to: "beta", text: "hola" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_ask")!.execute("c6", { to: "beta", text: "¿?" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		await expect(f.tools.get("herdr_launch")!.execute("c7", { cwd: "/tmp" })).rejects.toThrow("herdr-tools: sin herdr (HERDR_ENV ausente)");
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("herdr_send / herdr_ask through the glue: the framed text reaches the receiver, the answer is its turn; a blocked receiver is a job when pi-monitor is loaded, the recipe otherwise", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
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
	});

	it("inside herdr: nothing at start, no subscription ever; the read tools return the tree / the clean lines", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		expect(fake.requests).toEqual([]);
		const st = await f.tools.get("herdr_status")!.execute("c1", { lines: 1 });
		expect(st.content[0]?.type).toBe("text");
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		expect(st.content[0]?.text).toContain("● alpha pi w1:p1 working ~/dev/pi-herdr");
		const rd = await f.tools.get("herdr_read")!.execute("c2", { target: "alpha", lines: 2 });
		expect(rd.content[0]?.text).toBe("todo listo\n186 passed");
		expect(fake.requests.filter((r) => r.method === "agent.read").length).toBe(4); // 3 from status + 1 from read
		// Stateless (#65): no event feed to re-arm — nothing ever subscribes, and nothing is said.
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("herdr away mid-session is the tools' own error, and its return is the next call's: nothing to re-arm, nothing said", async () => {
		fake = await startFakeHerdr();
		let down = true;
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport, ...AGENT });
		await expect(f.tools.get("herdr_status")!.execute("c1", { lines: 0 })).rejects.toThrow(/^herdr-tools: sin herdr \(socket inaccesible — ENOENT\)/);
		down = false;
		const st = await f.tools.get("herdr_status")!.execute("c2", { lines: 0 });
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		// A failing call subscribes nothing and says nothing; neither does one that works.
		await expect(f.tools.get("herdr_read")!.execute("c3", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost"/);
		const closed = await f.tools.get("herdr_close")!.execute("c4", { targets: ["ghost"] });
		expect(closed.content[0]?.text).toContain("ghost");
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("tool errors travel as the §10 message (no wrapping, no stack)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await expect(f.tools.get("herdr_read")!.execute("c1", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost" — no existe; agentes: alpha/);
	});
});

describe("extension glue: herdr_launch through the tool", () => {
	it("a workspace of its own, the agent working, details carry the ids; herdr_status hints it; herdr_close closes it by name", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const tool = f.tools.get("herdr_launch")!;
		expect(tool.parameters.$id).toBe("HerdrLaunchParams");
		expect(tool.parameters.required).toBeUndefined();
		expect(tool.description).toMatch(/workspace/);
		const result = await tool.execute("call-1", { task: "responde solo OK", cwd: "/tmp" });
		expect(text(result)).toMatch(/^Lanzado responde-solo en w\d+:p\d+ \(workspace \w+ "responde-solo"/);
		// #59: /tmp is not a git repo (the real git runner says so through the glue) → a normal launch, said in the note.
		expect(result.details).toEqual({ name: "responde-solo", paneId: expect.stringMatching(/^w\d+:p\d+$/), tabId: expect.stringMatching(/^w\d+:t\d+$/), workspaceId: expect.stringMatching(/^w\d+$/), cwd: "/tmp", blocked: false, note: "/tmp no está en un repo git: lanzamiento normal sin worktree" });
		expect(methods()).toContain("agent.prompt");
		// Nothing waits and nothing follows it: no agent.wait, no subscription for it.
		expect(methods()).not.toContain("agent.wait");
		expect(methods()).not.toContain("events.subscribe");
		const status = await f.tools.get("herdr_status")!.execute("call-2", { scope: (result.details as { paneId: string }).paneId, lines: 0 });
		expect(text(status)).toContain("(lanzado por esta sesión)");
		const closed = await f.tools.get("herdr_close")!.execute("call-3", { targets: [(result.details as { name: string }).name] });
		expect(text(closed)).toBe(`responde-solo cerrado (workspace ${(result.details as { workspaceId: string }).workspaceId})`);
		expect(fake!.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: (result.details as { workspaceId: string }).workspaceId }]);
	});

	it("#92: a prompted launch arms the watcher — one handler, session_shutdown, which stops it", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const result = await f.tools.get("herdr_launch")!.execute("call-2", { task: "responde solo OK", cwd: "/tmp" });
		expect(text(result)).toMatch(/el watcher te avisa en cuanto asiente/);
		expect([...f.handlers.keys()]).toEqual(["session_shutdown"]);
		// pi has no unregister: the handler stays and its stop is idempotent (watcher.test.ts).
		await f.handlers.get("session_shutdown")!({ reason: "quit" }, undefined);
	});

	it("#92: a launch without a task arms nothing", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.tools.get("herdr_launch")!.execute("call-1", { cwd: "/tmp" });
		expect([...f.handlers.keys()]).toEqual([]);
	});
});

describe("herdr_delegate: registration and the monitor seam", () => {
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
		const m = monitorCtx();
		const { content, details } = await run(f.tools.get("herdr_delegate")!, "call-1", { tasks: [{ task: "say READY-1 and stop" }, { task: "say READY-2 and stop" }] }, m.ctx);
		const entries = (details as { entries: Array<{ index: number; name?: string; taskId?: string; error?: string }> }).entries;
		expect(entries.map((e) => [e.index, e.name, e.taskId, e.error])).toEqual([[0, "say-ready-stop", "mon-1", undefined], [1, "say-ready-stop-2", "mon-2", undefined]]);
		expect(m.calls.map((c) => c.name)).toEqual(["monitor", "monitor"]);
		expect(m.calls[0]!.args).toMatchObject({ description: "herdr_delegate say-ready-stop (/tmp)", persistent: true, ttl_ms: 604_800_000 });
		expect(m.calls[0]!.args).not.toHaveProperty("untilExit");
		expect(m.calls[0]!.args?.command).toMatch(/^set -u\n/);
		expect(methods()).not.toContain("agent.prompt");
		expect(content[0]!.text).toContain("2 de 2 encargos en marcha");
		// herdr_status marks them as launched by this session until the jobs close their tabs.
		const status = await f.tools.get("herdr_status")!.execute("call-2", { lines: 0 });
		expect((status.content as { text: string }[])[0]!.text).toContain("(lanzado por esta sesión)");
	});

	it("without pi-monitor: no nested call, nothing launched, nothing asked of herdr, every entry carries the install line", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const m = monitorCtx({ loaded: false });
		const { details } = await run(f.tools.get("herdr_delegate")!, "call-1", { tasks: [{ task: "one" }] }, m.ctx);
		const entries = (details as { entries: Array<{ index: number; error: string }> }).entries;
		expect(entries).toHaveLength(1);
		expect(entries[0]!.error).toContain("pi install git:github.com/kcurtet/pi-monitor");
		expect(m.calls).toEqual([]);
		// Stateless (#65): no start handshake, no subscription — herdr is not even asked anything.
		expect(methods()).toEqual([]);
	});

	it("an empty tasks array is refused by the schema before the handler runs", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const tool = f.tools.get("herdr_delegate")!;
		// The typebox schema itself: tasks must have at least one item.
		const { Value } = await import("typebox/value");
		expect(Value.Check(tool.parameters, { tasks: [] })).toBe(false);
		expect(Value.Check(tool.parameters, { tasks: [{ task: "x" }] })).toBe(true);
		expect(methods()).toEqual([]);
	});
});
