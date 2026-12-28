import { afterEach, describe, expect, it } from "vitest";
import extension from "../index.ts";
import { MONITOR_MAX_TTL_MS } from "../src/jobs/protocol.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { fakePi } from "./fake-pi.ts";

// `herdr_watch` v2 (#62) through the registered tool: the subscription is a job under the `monitor` seam.
// The job builders' shells are exercised in tests/watch-job.test.ts; here: validation, resolution, the seam, the text.

const AGENT = { agentDir: "/tmp/t62-watch-agent", cwd: "/tmp" };
const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

function inHerdr(server: FakeHerdr) {
	const f = fakePi();
	extension(f.pi, { env: { ...IN_HERDR, HOME: "/home/kx", HERDR_SOCKET_PATH: server.socketPath }, ...AGENT });
	return f;
}

/** pi's execute context with pi-monitor loaded (or not); `executeTool` records every nested call. */
function monitorCtx({ loaded = true, reply }: { loaded?: boolean; reply?: { isError: boolean; text: string; details?: Record<string, unknown> } } = {}) {
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	return {
		calls,
		ctx: {
			tools: loaded ? [{ name: "monitor" }, { name: "bash" }] : [{ name: "bash" }],
			executeTool: async (name: string, args: unknown) => {
				calls.push({ name, args: args as Record<string, unknown> });
				if (reply) return { isError: reply.isError, result: { content: [{ type: "text", text: reply.text }], details: reply.details } };
				return { isError: false, result: { content: [{ type: "text", text: `Started mon-${calls.length}` }], details: { taskId: `mon-${calls.length}` } } };
			},
		},
	};
}

describe("herdr_watch v2 through the tool (#62)", () => {
	it("agent by name: one monitor job, described by the agent, whose command targets its pane", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const res = await f.tools.get("herdr_watch")!.execute("c1", { agent: "beta" }, undefined, undefined, m.ctx);
		expect(res.content[0]?.text).toMatch(/^Vigilando a beta \(w2:p1\) — job mon-1\. /);
		expect(res.content[0]?.text).toMatch(/SETTLED <estado> <nombre> <panel> <seq>/);
		expect(res.content[0]?.text).toMatch(/IDLE <nombre> <estado>/);
		expect(res.content[0]?.text).toMatch(/para con monitor_stop mon-1\.$/);
		expect(res.details).toEqual({ taskId: "mon-1", description: "herdr_watch beta (w2:p1)", target: "agent", paneId: "w2:p1", name: "beta", keep: false });
		expect(m.calls).toHaveLength(1);
		expect(m.calls[0]?.name).toBe("monitor");
		const args = m.calls[0]?.args ?? {};
		expect(args.description).toBe("herdr_watch beta (w2:p1)");
		expect(args).toMatchObject({ persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true });
		expect(String(args.command)).toContain("herdr agent get w2:p1");
		expect(String(args.command)).toContain("herdr agent read w2:p1 --source recent-unwrapped");
	});

	it("agent by pane id resolves to the agent on it", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const res = await f.tools.get("herdr_watch")!.execute("c1", { agent: "w2:p1" }, undefined, undefined, m.ctx);
		expect(res.details).toMatchObject({ taskId: "mon-1", description: "herdr_watch beta (w2:p1)", paneId: "w2:p1", name: "beta" });
	});

	it("pane: the job is the pane predicate (command ended), described by the pane", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const res = await f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p2" }, undefined, undefined, m.ctx);
		expect(res.content[0]?.text).toMatch(/^Vigilando el panel w1:p2 — job mon-1\. /);
		expect(res.content[0]?.text).toMatch(/IDLE w1:p2/);
		expect(res.content[0]?.text).toMatch(/DONE w1:p2/);
		expect(res.details).toMatchObject({ taskId: "mon-1", description: "herdr_watch pane w1:p2", target: "pane", paneId: "w1:p2", keep: false });
		expect(res.details).not.toHaveProperty("name");
		expect(String(m.calls[0]?.args.command)).toContain("herdr pane process-info --pane w1:p2");
	});

	it("keep: the job outlives its first notice (untilExit false) and the text says so", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const res = await f.tools.get("herdr_watch")!.execute("c1", { agent: "beta", keep: true }, undefined, undefined, m.ctx);
		expect(m.calls[0]?.args).toMatchObject({ untilExit: false });
		expect(res.details).toMatchObject({ keep: true });
		expect(res.content[0]?.text).toMatch(/keep: espera el siguiente turno sea cual sea su estado y te avisa en CADA settle/);
	});

	it("match on a pane: the job is pane wait-output and the notice is MATCH", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		const res = await f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p2", match: "FIN" }, undefined, undefined, m.ctx);
		expect(String(m.calls[0]?.args.command)).toContain("herdr pane wait-output w1:p2 --match FIN");
		expect(res.content[0]?.text).toMatch(/MATCH w1:p2 <línea>/);
		expect(res.content[0]?.text).toContain('"FIN"');
		expect(res.details).toMatchObject({ target: "pane", paneId: "w1:p2", keep: false });
	});

	it("ruling 1: keep with match/regex on a pane is refused with the orchestrator's text, and nothing starts", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p2", match: "FIN", keep: true }, undefined, undefined, m.ctx)).rejects.toThrow(
			'herdr-tools: herdr_watch keep — `keep` es para el predicado "command ended"; para `match`/`regex`, llama sin `keep` y vuelve a llamar cuando quieras otra línea',
		);
		await expect(f.tools.get("herdr_watch")!.execute("c2", { pane: "w1:p2", regex: "^FIN$", keep: true }, undefined, undefined, m.ctx)).rejects.toThrow("para `match`/`regex`, llama sin `keep`");
		expect(m.calls).toEqual([]);
	});

	it("match/regex are for a pane, never for an agent (spec D6)", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { agent: "beta", regex: "x" }, undefined, undefined, m.ctx)).rejects.toThrow("herdr-tools: herdr_watch match/regex — solo con un panel (pane)");
		expect(m.calls).toEqual([]);
	});

	it("an invalid regex is refused at validation, as herdr_run does: no job is started (not one that ends FAILED exit 4)", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p2", regex: "(" }, undefined, undefined, m.ctx)).rejects.toThrow(/herdr_watch regex — regex inválida/);
		expect(m.calls).toEqual([]);
		// a valid one still starts its job
		await f.tools.get("herdr_watch")!.execute("c2", { pane: "w1:p2", regex: "^FIN " }, undefined, undefined, m.ctx);
		expect(m.calls).toHaveLength(1);
		expect(String(m.calls[0]?.args.command)).toContain("herdr pane wait-output w1:p2 --regex '^FIN ' --source recent --lines 40");
	});

	it("ruling 2: a target that does not exist is refused at once, nothing starts, and the error lists what exists", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { agent: "ghost" }, undefined, undefined, m.ctx)).rejects.toThrow('herdr-tools: herdr_watch agent "ghost" — no existe; agentes: ');
		await expect(f.tools.get("herdr_watch")!.execute("c2", { agent: "ghost" }, undefined, undefined, m.ctx)).rejects.toThrow(/no existe; agentes: .*beta \(w2:p1, pi, idle\).*; paneles sin agente: w1:p2/);
		await expect(f.tools.get("herdr_watch")!.execute("c3", { pane: "w9:p9" }, undefined, undefined, m.ctx)).rejects.toThrow('herdr-tools: herdr_watch pane "w9:p9" — no existe; paneles: w1:p1 (alpha), w1:p2, w2:p1 (beta), w2:p2 (sin nombre)');
		expect(m.calls).toEqual([]);
	});

	it("your own pane is refused: its settles are already your turns", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { agent: "alpha" }, undefined, undefined, m.ctx)).rejects.toThrow('herdr-tools: herdr_watch agent "alpha" — es tu propio panel (w1:p1)');
		expect(m.calls).toEqual([]);
	});

	it("your own pane is refused as a pane too (with or without match): its foreground is this pi, busy until the session ends — nothing starts", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p1" }, undefined, undefined, m.ctx)).rejects.toThrow('herdr-tools: herdr_watch pane "w1:p1" — es tu propio panel (w1:p1): su foreground es este pi');
		await expect(f.tools.get("herdr_watch")!.execute("c2", { pane: "w1:p1", match: "FIN" }, undefined, undefined, m.ctx)).rejects.toThrow('herdr-tools: herdr_watch pane "w1:p1" — es tu propio panel (w1:p1)');
		expect(m.calls).toEqual([]);
	});

	it("exactly one target per call", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx();
		await expect(f.tools.get("herdr_watch")!.execute("c1", {}, undefined, undefined, m.ctx)).rejects.toThrow("herdr-tools: herdr_watch target — exactamente uno de agent o pane (un objetivo por llamada)");
		await expect(f.tools.get("herdr_watch")!.execute("c2", { agent: "beta", pane: "w1:p2" }, undefined, undefined, m.ctx)).rejects.toThrow("exactamente uno de agent o pane");
		expect(m.calls).toEqual([]);
	});

	it("without pi-monitor: nothing starts, and the answer is one line with the install line and the recipe", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx({ loaded: false });
		const res = await f.tools.get("herdr_watch")!.execute("c1", { agent: "beta" }, undefined, undefined, m.ctx);
		const text = res.content[0]?.text ?? "";
		expect(text).not.toContain("\n");
		expect(text).toMatch(/^pi-monitor no está cargado en este pi \(no hay tool `monitor`\): no se arrancó nada\. /);
		expect(text).toContain("pi install git:github.com/kcurtet/pi-monitor");
		expect(text).toContain("herdr agent wait <nombre> --until idle --until done --until blocked");
		expect(res.details).toMatchObject({ target: "agent", paneId: "w2:p1", name: "beta" });
		expect(res.details).not.toHaveProperty("taskId");
		expect(m.calls).toEqual([]);
	});

	it("a job pi-monitor refuses is an error that names pi-monitor's text", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const m = monitorCtx({ reply: { isError: true, text: "monitor: ttl_ms must be > 0" } });
		await expect(f.tools.get("herdr_watch")!.execute("c1", { agent: "beta" }, undefined, undefined, m.ctx)).rejects.toThrow("herdr-tools: herdr_watch — pi-monitor no arrancó el job: monitor: ttl_ms must be > 0");
	});

	it("details.logs (the job's stdout/stderr files) is passed through", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const logs = { stdout: "/tmp/t62-logs/mon-7.out", stderr: "/tmp/t62-logs/mon-7.err" };
		const m = monitorCtx({ reply: { isError: false, text: "Started mon-7", details: { taskId: "mon-7", logs } } });
		const res = await f.tools.get("herdr_watch")!.execute("c1", { pane: "w1:p2", lines: 4 }, undefined, undefined, m.ctx);
		expect(res.details).toMatchObject({ taskId: "mon-7", logs });
	});
});
