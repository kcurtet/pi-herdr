import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { BUILDER_RECIPE } from "../index.ts";
import { HerdrUnavailableError } from "../src/errors.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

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

// v3 (#65, #94): the stateless tools — v1's nine stateless ones + herdr_layout (#57) + herdr_launch (#56) + herdr_agent (#93), in registration order. No job tool (D28).
const TOOL_NAMES = ["herdr_status", "herdr_read", "herdr_close", "herdr_open", "herdr_layout", "herdr_launch", "herdr_agent", "herdr_run", "herdr_keys", "herdr_send", "herdr_ask"];

describe("the tool list (#65): stateless", () => {
	it("loads with the eleven tools and nothing else: no herdr_dispatch / herdr_unwatch / herdr_delegate / herdr_watch, no /herdr command, no session handler, no message, nothing read or written under the agent dir — an old config file is ignored", () => {
		const agentDir = agentDirWithOldConfig();
		try {
			const before = tree(agentDir);
			const f = fakePi();
			extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: "/nonexistent/herdr.sock" }, cwd: "/tmp", agentDir, selfExtension: join(agentDir, "nowhere", "index.ts") });
			expect([...f.tools.keys()]).toEqual(TOOL_NAMES);
			expect(f.tools.has("herdr_dispatch")).toBe(false);
			expect(f.tools.has("herdr_unwatch")).toBe(false);
			expect(f.tools.has("herdr_delegate")).toBe(false);
			expect(f.tools.has("herdr_watch")).toBe(false);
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
	it("registers the eleven tools with $id schemas and model-facing descriptions", () => {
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
		const properties = launch.parameters.properties as Record<string, { description?: string; anyOf?: { const?: string; type?: string; items?: unknown; minItems?: number }[] }>;
		expect(properties.tier?.anyOf?.map((v) => v.const)).toEqual(["frontier", "standard", "fast"]);
		expect(properties.thinking?.anyOf?.map((v) => v.const)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(properties.skills).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "array" }] });
		expect(properties.extensions?.description).toMatch(/integración de estado de herdr y esta misma extensión/);
		// D1 (NUT-63): an explicit list owns the list — the consequence is said in the description, for the model that passes one.
		expect(properties.extensions?.description).toMatch(/nada se inyecta detrás/);
		expect(properties.extensions?.description).toMatch(/sin el trailer de buzones.*el watcher sigue avisando su asentamiento; ciérralo con herdr_close por su nombre/);
		expect(properties.extensions?.description).not.toMatch(/force:true por su id|no reporta su estado/);
		// #65: no config file and no `/herdr` command left in the model-facing text.
		expect(JSON.stringify(launch.parameters)).not.toMatch(/herdr-tools\.json|`\/herdr`/);
		// herdr_agent (#93): the preset is the one required field; what it may pass on top is little.
		const agentTool = f.tools.get("herdr_agent")!;
		expect(agentTool.parameters.$id).toBe("HerdrAgentParams");
		expect(agentTool.parameters.required).toEqual(["preset"]);
		expect(Object.keys(agentTool.parameters.properties)).toEqual(["preset", "task", "taskRef", "cwd", "name", "worktree", "timeout", "skills"]);
		// NUT-171: `skills` is the exception among the explicit fields — added to the preset's, not a replacement; resolved by the launch.
		const agentProps = agentTool.parameters.properties as Record<string, { description?: string; type?: string; items?: { type: string }; minItems?: number }>;
		expect(agentProps.skills).toMatchObject({ type: "array", items: { type: "string" }, minItems: 1 });
		// It is herdr_launch's list arm exactly — the arm found by its shape, never by position, so its disappearance throws instead of comparing the wrong one.
		const listArm = properties.skills?.anyOf?.find((arm) => arm.type === "array")!;
		expect(agentProps.skills).toMatchObject({ type: "array", items: listArm.items, minItems: listArm.minItems });
		expect(agentProps.skills?.description).toMatch(/se añaden a las skills del preset/i);
		expect(agentProps.skills?.description).toMatch(/resuelven al lanzar/);
		expect(agentTool.description).toMatch(/worktree, timeout\) gana; `skills` se añade a las del preset/);
		expect(agentTool.description).toMatch(/presets\.json/);
		expect(agentTool.description).toMatch(/sin reload/);
		expect(agentTool.description).toMatch(/idle/);
		// NUT-148: the builder recipe is the rule, said once (BUILDER_RECIPE) wherever the model reads about the worktree — herdr_launch's parameter and description, herdr_agent's parameter and description. Its three claims are pinned here, never its wording copied.
		const claims: [string, RegExp][] = [
			["from the main checkout", /checkout principal/],
			["nested under the launcher's", /anidada bajo la del orquestador/],
			["never by hand", /nunca crees worktrees a mano/],
		];
		for (const [claim, re] of claims) expect(BUILDER_RECIPE, claim).toMatch(re);
		const said: [string, string | undefined][] = [
			["herdr_launch worktree", properties.worktree?.description],
			["herdr_launch description", launch.description],
			["herdr_agent worktree", agentProps.worktree?.description],
			["herdr_agent description", agentTool.description],
		];
		for (const [where, text] of said) expect(text, where).toContain(BUILDER_RECIPE);
		expect(JSON.stringify([...f.tools.values()].map((t) => t.description))).not.toMatch(/herdr-tools\.json|`\/herdr`|herdr_dispatch|herdr_unwatch/);
		// No model-facing text cites a ticket: the numbers mean nothing to the model (descriptions and every parameter's).
		const modelFacing = [...f.tools.values()].flatMap((t) => [t.description, ...Object.values((t.parameters.properties ?? {}) as Record<string, { description?: string }>).map((p) => p.description ?? "")]);
		expect(modelFacing.filter((text) => /#\d+[:.)]/.test(text))).toEqual([]);
		expect(f.commands.size).toBe(0);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/lanzados con herdr_agent o herdr_launch/);
		// The D7 rule is told to the model where it reads it: a dirty or unmerged worktree stays open, the record stays live.
		expect(close.description).toMatch(/worktree solo si el checkout está limpio y la rama está en su base; si no, queda abierto con el motivo y el registro sigue vivo/);
		expect((close.parameters.properties!.targets as { description: string }).description).toMatch(/NO cerrado — worktree conservado/);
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
		// NUT-57: the wait matches the clean lines (herdr_read's cleaning), ends at the agent's settle, and points a longer wait at `monitor`.
		expect(run.description).toMatch(/misma limpieza que herdr_read/);
		expect(run.description).toMatch(/tras trabajar desde el comando, queda idle\|done\|blocked sin coincidir nada, la espera acaba ahí \(no coincidió; el agente quedó <estado>\)/);
		expect(run.description).toMatch(/`monitor` sobre un agente lanzado/);
		const keys = f.tools.get("herdr_keys")!;
		expect(keys.parameters.$id).toBe("HerdrKeysParams");
		expect(keys.parameters.required).toEqual(["target", "keys"]);
		expect(keys.description).toMatch(/ctrl\+c/);
		const send = f.tools.get("herdr_send")!;
		expect(send.parameters.$id).toBe("HerdrSendParams");
		expect(send.parameters.required).toEqual(["to", "text"]);
		expect(Object.keys(send.parameters.properties).sort()).toEqual(["text", "to"]);
		// The honest contract, in the description: not RPC, what a working receiver does, what a blocked one gets (D27: an error, no queue).
		expect(send.description).toMatch(/SIN esperar respuesta/);
		expect(send.description).toMatch(/\[Mensaje de /);
		expect(send.description).toMatch(/sustituye la consigna/);
		expect(send.description).toMatch(/blocked o arrancando → error \(D27: no hay cola/);
		expect(send.description).not.toMatch(/cola \(taskId|en cola|interrupt|pi-monitor/);
		const ask = f.tools.get("herdr_ask")!;
		expect(ask.parameters.$id).toBe("HerdrAskParams");
		expect(ask.parameters.required).toEqual(["to", "text"]);
		expect(ask.parameters.properties.timeoutMs).toMatchObject({ minimum: 1, maximum: 300_000 });
		expect(ask.description).toMatch(/NO es RPC/);
		expect(ask.description).toMatch(/último turno/);
		expect(ask.description).toMatch(/se aceptan ambas/);
		expect(ask.description).toMatch(/corta cualquier interbloqueo/);
	});

	it("herdr_run's details carry the settle (NUT-57): `settled` names the state the pane's agent ended in; `null` when a line matched", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		// The own pane gets an agent that works, then is idle, with nothing matching: the wait ends at the settle.
		let reads = 0;
		fake.after("pane.read", (req) => {
			const paneId = String(req.params.pane_id);
			const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha")!;
			const { name: _name, title: _title, ...record } = alpha;
			if (++reads <= 2) {
				const status = reads === 1 ? "working" : "idle";
				const snapshot = fake!.snapshot();
				fake!.setSnapshot({ ...snapshot, agents: [...snapshot.agents.filter((a) => a.pane_id !== paneId), { ...record, pane_id: paneId, agent_status: status }] });
			}
		});
		const run = f.tools.get("herdr_run")!;
		const settled = await run.execute("r1", { command: "pi", waitOutput: { match: "never appears", timeoutMs: 20_000 } });
		expect(settled.details).toMatchObject({ own: true, closed: true, timedOut: false, settled: "idle", matchedLine: null });
		// A line that matches ends the wait by itself: nothing settled.
		fake!.after("pane.split", (_req, reply) => {
			const result = "result" in reply ? reply.result : undefined;
			const pane = result && typeof result === "object" && "pane" in result ? (result.pane as { pane_id?: unknown }).pane_id : undefined;
			if (typeof pane === "string") fake!.setReads({ ...fake!.reads(), [pane]: " listo\n(done)" });
		});
		reads = 2;
		const matched = await run.execute("r2", { command: "npm test", waitOutput: { match: "listo", timeoutMs: 20_000 } });
		expect(matched.details).toMatchObject({ own: true, closed: true, timedOut: false, settled: null, matchedLine: " listo" });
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

	it("herdr_send / herdr_ask through the glue: the framed text reaches the receiver, the answer is its turn; a blocked receiver is an error, nothing is typed (D27)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		const sent = await f.tools.get("herdr_send")!.execute("s1", { to: "beta", text: "para cuando" });
		expect(sent.content).toEqual([{ type: "text", text: "Enviado a beta (w2:p1, idle): entregado — lo procesa como turno nuevo." }]);
		expect(sent.details).toMatchObject({ to: "beta", target: "beta", paneId: "w2:p1", sent: "[Mensaje de alpha w1:p1] para cuando" });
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
		// D27: a blocked receiver is an error of the call — nothing typed, no job, no recipe.
		fake.setStatus("w2:p1", "blocked");
		const promptsBefore = fake.requests.filter((r) => r.method === "agent.prompt").length;
		await expect(f.tools.get("herdr_send")!.execute("s2", { to: "beta", text: "cuando puedas" })).rejects.toThrow(/^herdr-tools: herdr_send to "beta" — beta \(w2:p1, blocked\) — está blocked .*nada tecleado \(D27/);
		expect(fake.requests.filter((r) => r.method === "agent.prompt").length).toBe(promptsBefore);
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
	it("a tab of this session's workspace (the default, D28), the agent working, details carry the ids; herdr_status hints it; herdr_close closes it by name — its tab, never the workspace", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const tool = f.tools.get("herdr_launch")!;
		expect(tool.parameters.$id).toBe("HerdrLaunchParams");
		expect(tool.parameters.required).toBeUndefined();
		// The texts say the default: the description, and the schema's topology.
		expect(tool.description).toMatch(/Default: tab nueva en la workspace de esta sesión/);
		expect(JSON.stringify(tool.parameters.properties?.topology)).toMatch(/tab \(default/);
		const result = await tool.execute("call-1", { task: "responde solo OK", cwd: "/tmp" });
		expect(text(result)).toMatch(/^Lanzado responde-solo en w1:p\d+ \(tab w1:t\d+ en la workspace w1 · cwd \/tmp\)/);
		// #59: /tmp is not a git repo (the real git runner says so through the glue) → a normal launch, said in the note.
		expect(result.details).toEqual({ name: "responde-solo", paneId: expect.stringMatching(/^w1:p\d+$/), tabId: expect.stringMatching(/^w1:t\d+$/), workspaceId: "w1", cwd: "/tmp", blocked: false, note: "/tmp no está en un repo git: lanzamiento normal sin worktree" });
		expect(methods()).toContain("tab.create");
		expect(methods()).not.toContain("workspace.create");
		expect(methods()).toContain("agent.prompt");
		// Nothing waits and nothing follows it: no agent.wait, no subscription for it.
		expect(methods()).not.toContain("agent.wait");
		expect(methods()).not.toContain("events.subscribe");
		const status = await f.tools.get("herdr_status")!.execute("call-2", { scope: (result.details as { paneId: string }).paneId, lines: 0 });
		expect(text(status)).toContain("(lanzado por esta sesión)");
		const closed = await f.tools.get("herdr_close")!.execute("call-3", { targets: [(result.details as { name: string }).name] });
		expect(text(closed)).toBe(`responde-solo cerrado (tab ${(result.details as { tabId: string }).tabId})`);
		expect(fake!.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: (result.details as { tabId: string }).tabId }]);
		expect(methods()).not.toContain("workspace.close");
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
