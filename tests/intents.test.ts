import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { readAgentOutput } from "../src/intents/read.ts";
import { READ_DEFAULT_LINES } from "../src/readclean.ts";
import { status, STATUS_DEFAULT_LINES } from "../src/intents/status.ts";
import { socketTransport } from "../src/transport/socket.ts";
import { CHROME_READ, sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

function client(): HerdrClient {
	if (!fake) throw new Error("fake not started");
	return createClient({ env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath }, transport: socketTransport({ socketPath: fake.socketPath }) });
}

/** status() with the home used by the sample snapshot, so cwd renders as `~/…`. */
function st(args: { scope?: string; lines?: number }): Promise<string> {
	return status(client(), args, { home: "/home/kx" });
}

/** Default fake output per agent: CHROME_READ (alpha), " listo / sin warnings" (beta), " done" (w2:p2). */
const ALPHA_CLEAN = "todo listo\n186 passed";
const BETA_CLEAN = "listo\nsin warnings";

describe("herdr_status — sin scope: full tree", () => {
	it("workspaces → tabs → panes with agents (name, kind, state, cwd, title) and their clean last lines; bare panes as ○", async () => {
		fake = await startFakeHerdr();
		const out = await st({ lines: 2 });
		expect(out).toBe(
			[
				"herdr 0.9.5 · 2 workspaces · 4 panes · 3 agents · focus w1:p1",
				"",
				'workspace w1 "pi-herdr" (focused) · 1 tab · 2 panes · working',
				'  tab w1:t1 "1" (focused) · 2 panes',
				'    ● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"',
				"      todo listo",
				"      186 passed",
				"    ○ w1:p2 (no agent) ~/dev/pi-herdr",
				'workspace w2 "nyx" · 1 tab · 2 panes · idle',
				'  tab w2:t1 "nyx" · 2 panes',
				"    ● beta pi w2:p1 idle ~/dev/nyx",
				"      listo",
				"      sin warnings",
				"    ● w2:p2 claude done ~/dev/nyx",
				"      done",
			].join("\n"),
		);
	});

	it("reads each agent through agent.read (max lines overshoot) and never pane.read for agents", async () => {
		fake = await startFakeHerdr();
		await st({ lines: 5 });
		const reads = fake.requests.filter((r) => r.method !== "ping" && r.method !== "session.snapshot");
		expect(reads.map((r) => `${r.method} ${String(r.params.target ?? r.params.pane_id)}`)).toEqual([
			"agent.read w1:p1",
			"agent.read w2:p1",
			"agent.read w2:p2",
		]);
		for (const r of reads) {
			expect(r.params.source).toBe("recent_unwrapped");
			expect(r.params.lines).toBeGreaterThan(5);
		}
	});

	it("lines: 0 → tree without output and zero reads", async () => {
		fake = await startFakeHerdr();
		const out = await st({ lines: 0 });
		expect(out).not.toContain("todo listo");
		expect(out).toContain("● alpha pi w1:p1 working");
		expect(fake.requests.map((r) => r.method)).toEqual(["ping", "session.snapshot"]);
	});

	it("default lines = 15; an agent whose read fails is annotated, the rest of the tree survives", async () => {
		fake = await startFakeHerdr();
		expect(STATUS_DEFAULT_LINES).toBe(15);
		fake.on("agent.read", (req) =>
			String(req.params.target) === "w2:p1" ? { error: { code: "agent_not_found", message: "gone racing" } } : { result: { type: "pane_read", read: { text: "x" } } },
		);
		const out = await st({ lines: 1 });
		expect(out).toContain("(output unavailable: herdr agent.read: agent_not_found — gone racing)");
		expect(out).toContain("● alpha pi w1:p1 working");
	});

	it("one workspace, one pane, one agent: every count is singular — the header (1 workspace · 1 pane · 1 agent), workspaceLine and tabLine (· 1 tab · 1 pane)", async () => {
		fake = await startFakeHerdr();
		const full = sampleSnapshot();
		fake.setSnapshot({
			...full,
			workspaces: [{ ...full.workspaces[0]!, pane_count: 1 }],
			tabs: [{ ...full.tabs[0]!, pane_count: 1 }],
			panes: full.panes.filter((p) => p.pane_id === "w1:p1"),
			agents: full.agents.filter((a) => a.pane_id === "w1:p1"),
		});
		const out = await st({ lines: 0 });
		expect(out.split("\n")).toEqual([
			"herdr 0.9.5 · 1 workspace · 1 pane · 1 agent · focus w1:p1",
			"",
			'workspace w1 "pi-herdr" (focused) · 1 tab · 1 pane · working',
			'  tab w1:t1 "1" (focused) · 1 pane',
			'    ● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"',
		]);
	});

	it("a working agent (agent.read → agent_not_idle) falls back to pane.read visible so its screen is still shown", async () => {
		fake = await startFakeHerdr();
		const notIdle = { error: { code: "agent_not_idle", message: "cannot read 65 lines while w1:p1 is working" } };
		fake.on("agent.read", (req) => (String(req.params.target) === "w1:p1" ? notIdle : { result: { type: "pane_read", read: { text: "x" } } }));
		fake.on("pane.read", (req) => ({ result: { type: "pane_read", read: { pane_id: String(req.params.pane_id), text: "── ⠴ Working ──────\n editando src/a.ts   " } } }));
		const out = await st({ scope: "w1:p1", lines: 3 });
		expect(out.split("\n").slice(-2)).toEqual(["    (agent working — visible screen)", "    editando src/a.ts"]);
		expect(out).not.toContain("⠴ Working");
		const pane = fake.requests.find((r) => r.method === "pane.read");
		expect(pane?.params).toEqual({ pane_id: "w1:p1", source: "visible", lines: expect.any(Number), strip_ansi: true, format: "text" });
	});

	it("working agent whose screen cannot be read either → annotated without CLI-isms, tree intact", async () => {
		fake = await startFakeHerdr();
		fake.on("agent.read", (req) => (String(req.params.target) === "w1:p1" ? { error: { code: "agent_not_idle", message: "cannot read 65 lines … use --source visible" } } : { result: { type: "pane_read", read: { text: "x" } } }));
		fake.on("pane.read", () => ({ error: { code: "pane_not_found", message: "pane gone" } }));
		const out = await st({ scope: "w1:p1", lines: 1 });
		expect(out.split("\n").slice(-1)).toEqual(["    (output unavailable: the agent is working and its screen could not be read: herdr pane.read: pane_not_found — pane gone)"]);
		expect(out).not.toContain("--source");
	});

	it("more than 20 agents → truncated with an explicit note", async () => {
		const snap = sampleSnapshot();
		const many = Array.from({ length: 23 }, (_, i) => ({ ...snap.agents[0], name: `a${i}`, pane_id: `w1:p${i + 10}` }));
		snap.agents = many;
		snap.panes = [...snap.panes, ...many.map((a) => ({ ...snap.panes[0], pane_id: a.pane_id, terminal_id: `t${a.pane_id}` }))];
		fake = await startFakeHerdr({ snapshot: snap });
		const out = await st({ lines: 1 });
		expect(out).toContain("(+3 agents not read: herdr_status reads at most 20 — use scope)");
		expect(fake.requests.filter((r) => r.method === "agent.read")).toHaveLength(20);
	});

	it("an agent whose record is `closing` (herdr_close's removal is out) is shown as `closing`, like working, with its last lines (NUT-204)", async () => {
		fake = await startFakeHerdr();
		const out = await status(client(), { lines: 2 }, { home: "/home/kx", launched: [{ paneId: "w1:p1", status: "closing" }] });
		expect(out.split("\n").slice(4, 7)).toEqual(["    ● alpha pi w1:p1 closing ~/dev/pi-herdr \"ticket #33\" (launched by this session)", "      todo listo", "      186 passed"]);
		// A live record changes nothing: herdr's state is printed as it is.
		const live = await status(client(), { lines: 0 }, { home: "/home/kx", launched: [{ paneId: "w1:p1", status: "live" }] });
		expect(live).toContain("    ● alpha pi w1:p1 working ~/dev/pi-herdr \"ticket #33\" (launched by this session)");
	});
});

describe("herdr_status — con scope", () => {
	it("workspace id → only that workspace subtree", async () => {
		fake = await startFakeHerdr();
		const out = await st({ scope: "w2", lines: 1 });
		expect(out).toBe(
			[
				'workspace w2 "nyx" · 1 tab · 2 panes · idle',
				'  tab w2:t1 "nyx" · 2 panes',
				"    ● beta pi w2:p1 idle ~/dev/nyx",
				"      sin warnings",
				"    ● w2:p2 claude done ~/dev/nyx",
				"      done",
			].join("\n"),
		);
		expect(fake.requests.filter((r) => r.method === "agent.read").map((r) => r.params.target)).toEqual(["w2:p1", "w2:p2"]);
	});

	it("tab id → only that tab", async () => {
		fake = await startFakeHerdr();
		const out = await st({ scope: "w2:t1", lines: 0 });
		expect(out).toBe(['tab w2:t1 "nyx" · 2 panes · workspace w2 "nyx"', "  ● beta pi w2:p1 idle ~/dev/nyx", "  ● w2:p2 claude done ~/dev/nyx"].join("\n"));
	});

	it("pane id / agent name → detail of that agent (ids, state flags, session) + its recent lines", async () => {
		fake = await startFakeHerdr();
		const out = await st({ scope: "alpha", lines: 2 });
		expect(out).toBe(
			[
				'● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"',
				'  workspace w1 "pi-herdr" · tab w1:t1 · focused: no · interactive_ready: no · state_change_seq: 12',
				"  terminal: pi - pi-herdr",
				"    todo listo",
				"    186 passed",
			].join("\n"),
		);
		const byPane = await st({ scope: "w1:p1", lines: 0 });
		expect(byPane.split("\n")[0]).toBe('● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"');
	});

	it("pane without agent → pane detail, no read attempted", async () => {
		fake = await startFakeHerdr();
		const out = await st({ scope: "w1:p2", lines: 3 });
		expect(out).toBe(["○ w1:p2 (no agent) ~/dev/pi-herdr", '  workspace w1 "pi-herdr" · tab w1:t1 · focused: no'].join("\n"));
		expect(fake.requests.some((r) => r.method === "pane.read" || r.method === "agent.read")).toBe(false);
	});

	it("unknown scope → error listing workspaces and agents", async () => {
		fake = await startFakeHerdr();
		await expect(st({ scope: "nope" })).rejects.toThrow(
			'herdr-tools: herdr_status scope "nope" — does not exist; workspaces: w1 "pi-herdr", w2 "nyx"; tabs: w1:t1, w2:t1; agents: alpha (w1:p1), beta (w2:p1)',
		);
	});

	it("invalid lines → own validation error, nothing sent", async () => {
		fake = await startFakeHerdr();
		await expect(st({ lines: -1 })).rejects.toThrow("herdr-tools: herdr_status lines — must be an integer ≥ 0 (received -1)");
		expect(fake.requests).toHaveLength(0);
	});
});

describe("herdr_read", () => {
	it("by name: exactly N clean lines (recent-unwrapped), via agent.read", async () => {
		fake = await startFakeHerdr();
		const out = await readAgentOutput(client(), { target: "alpha", lines: 2 });
		expect(out).toBe("todo listo\n186 passed"); // box margin (1 leading space) dedented
		expect(fake.requests[1].method).toBe("agent.read");
		expect(fake.requests[1].params.target).toBe("alpha");
		expect(fake.requests[1].params.source).toBe("recent_unwrapped");
	});

	it("asks for exactly the clean lines available when the output is shorter than N", async () => {
		fake = await startFakeHerdr();
		expect(await readAgentOutput(client(), { target: "beta", lines: 50 })).toBe(BETA_CLEAN);
		expect(await readAgentOutput(client(), { target: "alpha", lines: 50 })).toBe(ALPHA_CLEAN);
	});

	it("lines: 1 → the last clean line only", async () => {
		fake = await startFakeHerdr();
		expect(await readAgentOutput(client(), { target: "alpha", lines: 1 })).toBe("186 passed");
	});

	it("default lines = 200; raw window overshoots so cleaning leaves N lines", async () => {
		expect(READ_DEFAULT_LINES).toBe(200);
		fake = await startFakeHerdr();
		await readAgentOutput(client(), { target: "alpha" });
		expect(fake.requests[1].params.lines).toBeGreaterThan(200);
		expect(fake.requests[1].params.lines).toBeLessThanOrEqual(2000);
	});

	it("by pane_id → pane.read with default source recent_unwrapped, still cleaned", async () => {
		fake = await startFakeHerdr();
		const out = await readAgentOutput(client(), { target: "w2:p1", lines: 5 });
		expect(out).toBe(BETA_CLEAN);
		expect(fake.requests[1].method).toBe("pane.read");
		expect(fake.requests[1].params).toEqual({ pane_id: "w2:p1", source: "recent_unwrapped", lines: expect.any(Number), strip_ansi: true, format: "text" });
	});

	it("by pane_id with source → honoured", async () => {
		fake = await startFakeHerdr();
		await readAgentOutput(client(), { target: "w1:p2", lines: 3, source: "visible" });
		expect(fake.requests[1].params.source).toBe("visible");
	});

	it("source with an agent name → agent.read carries it (default recent_unwrapped)", async () => {
		fake = await startFakeHerdr();
		await readAgentOutput(client(), { target: "beta", source: "visible", lines: 5 });
		expect(fake.requests[1].method).toBe("agent.read");
		expect(fake.requests[1].params.source).toBe("visible");
		expect(fake.requests.some((r) => r.method === "pane.read")).toBe(false);
	});

	it("working agent by name (agent.read → agent_not_idle) → marker + its visible screen via pane.read", async () => {
		fake = await startFakeHerdr();
		fake.on("agent.read", () => ({ error: { code: "agent_not_idle", message: "cannot read 65 lines while w1:p1 is working: … or use --source visible" } }));
		fake.on("pane.read", (req) => ({ result: { type: "pane_read", read: { pane_id: String(req.params.pane_id), text: "── ⠴ Working ──────\n editando src/a.ts" } } }));
		const out = await readAgentOutput(client(), { target: "alpha", lines: 3 });
		expect(out).toBe("(agent working — visible screen)\neditando src/a.ts");
		expect(fake.requests.filter((r) => r.method !== "ping").map((r) => [r.method, r.params.target ?? r.params.pane_id ?? "", r.params.source ?? ""].filter(Boolean).join(" "))).toEqual([
			"agent.read alpha recent_unwrapped",
			"session.snapshot",
			"pane.read w1:p1 visible",
		]);
	});

	it("working agent by pane_id → same marker, no agent.read round-trip", async () => {
		fake = await startFakeHerdr();
		// pane.read recent_unwrapped on a working pane is refused by herdr with the same code
		fake.on("pane.read", (req) =>
			req.params.source === "recent_unwrapped"
				? { error: { code: "agent_not_idle", message: "cannot read while working: use --source visible" } }
				: { result: { type: "pane_read", read: { pane_id: String(req.params.pane_id), text: " pantalla" } } },
		);
		const out = await readAgentOutput(client(), { target: "w1:p1", lines: 3 });
		expect(out).toBe("(agent working — visible screen)\npantalla");
		expect(fake.requests.filter((r) => r.method !== "ping").map((r) => `${r.method} ${String(r.params.pane_id)} ${String(r.params.source)}`)).toEqual([
			"pane.read w1:p1 recent_unwrapped",
			"pane.read w1:p1 visible",
		]);
	});

	it("working agent whose screen cannot be read either → §10 error without CLI-isms, pointing at herdr_read({source: visible})", async () => {
		fake = await startFakeHerdr();
		fake.on("agent.read", () => ({ error: { code: "agent_not_idle", message: "cannot read … use --source visible" } }));
		fake.on("pane.read", () => ({ error: { code: "pane_not_found", message: "pane gone" } }));
		const err = await readAgentOutput(client(), { target: "alpha", lines: 3 }).catch((e: unknown) => e);
		expect((err as Error).message).toBe(
			'herdr-tools: herdr_read target "alpha" — the agent is working and its screen could not be read: herdr pane.read: pane_not_found — pane gone. Retry when it is idle or use herdr_read({target: "alpha", source: "visible"}).',
		);
		expect((err as Error).message).not.toContain("--source");
	});

	it("unknown target → error listing the available agents (and bare panes)", async () => {
		fake = await startFakeHerdr();
		const err = await readAgentOutput(client(), { target: "ghost" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as Error).message).toBe(
			'herdr-tools: herdr_read target "ghost" — does not exist; agents: alpha (w1:p1, pi, working), beta (w2:p1, pi, idle), w2:p2 (claude, done, unnamed); panes without an agent: w1:p2',
		);
	});

	it("unknown pane_id → same listing, via pane_not_found", async () => {
		fake = await startFakeHerdr();
		await expect(readAgentOutput(client(), { target: "w9:p9" })).rejects.toThrow(/^herdr-tools: herdr_read target "w9:p9" — does not exist; agents: alpha/);
	});

	it("invalid source → §10 error naming the valid values, nothing sent", async () => {
		fake = await startFakeHerdr();
		await expect(readAgentOutput(client(), { target: "beta", source: "bogus" })).rejects.toThrow(
			"herdr-tools: herdr_read source — must be one of visible|recent|recent_unwrapped|detection (received bogus)",
		);
		expect(fake.requests).toHaveLength(0);
	});

	it("lines: 0 → empty output without any request (not even a ping)", async () => {
		fake = await startFakeHerdr();
		expect(await readAgentOutput(client(), { target: "alpha", lines: 0 })).toBe("");
		expect(fake.requests).toHaveLength(0);
	});

	it("empty output → explicit placeholder instead of an empty string", async () => {
		fake = await startFakeHerdr({ reads: { alpha: "" } });
		expect(await readAgentOutput(client(), { target: "alpha", lines: 5 })).toBe("(no output captured)");
	});

	it("empty target / bad lines → validation errors, nothing sent", async () => {
		fake = await startFakeHerdr();
		await expect(readAgentOutput(client(), { target: "" })).rejects.toThrow(/^herdr-tools: herdr_read target — empty/);
		await expect(readAgentOutput(client(), { target: "alpha", lines: 1.5 })).rejects.toThrow(/^herdr-tools: herdr_read lines — must be an integer ≥ 0/);
		expect(fake.requests).toHaveLength(0);
	});
});

describe("fixtures captured from a live herdr satisfy the hand-written types", () => {
	it("agent.list / agent.get envelopes parse through the client", async () => {
		const list = JSON.parse(readFileSync(new URL("./fixtures/agent-list.json", import.meta.url), "utf8")) as { result: unknown };
		const get = JSON.parse(readFileSync(new URL("./fixtures/agent-get.json", import.meta.url), "utf8")) as { result: unknown };
		fake = await startFakeHerdr();
		fake.on("agent.list", () => ({ result: list.result }));
		fake.on("agent.get", () => ({ result: get.result }));
		const agents = await client().listAgents();
		expect(agents.map((a) => a.name)).toEqual(["dash-patch", undefined]);
		expect(agents[1].agent_status).toBe("working");
		expect((await client().getAgent("dash-patch")).interactive_ready).toBe(true);
	});
});
