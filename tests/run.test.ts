import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { runCommand, type RunResult } from "../src/intents/run.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { isRecord, type AgentInfo, type AgentStatus, type SessionSnapshot } from "../src/herdr-types.ts";
import { rawWindowFor } from "../src/readclean.ts";
import { CHROME_READ, sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p2", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };

/** Poll pause of the wait in tests: the fake clock advances by it, nothing really sleeps. */
const POLL_MS = 250;

interface Rig {
	client: HerdrClient;
	owned: OwnedRegistry;
	/** NUT-64: the agents this session launched — none, until a test adds one. */
	launches: LaunchRegistry;
	env: Record<string, string | undefined>;
	run(args: Record<string, unknown>): Promise<RunResult>;
	/** The clock the wait runs on: `sleep` advances it by what it was asked to wait. */
	setClock(startMs: number): void;
	/** The wait's clock as the injected `now` sees it. */
	clockMs(): number;
}

function rig(server: FakeHerdr): Rig {
	const herdrEnv = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env: herdrEnv });
	const owned = new OwnedRegistry();
	const launches = new LaunchRegistry();
	const clock = { now: 0 };
	return {
		client,
		owned,
		launches,
		env: herdrEnv,
		run: (args) =>
			runCommand(client, args, {
				env: herdrEnv,
				// NUT-193: the caller's cwd for the admission of a given pane — the sample's w2:p1 (beta) is seated here; the own pane's default cwd is this one too now.
				cwd: "/home/kx/dev/nyx",
				owned,
				launches,
				now: () => clock.now,
				sleep: async (ms) => {
					clock.now += ms;
				},
				pollMs: POLL_MS,
			}),
		setClock: (startMs) => {
			clock.now = startMs;
		},
		clockMs: () => clock.now,
	};
}

const calls = (server: FakeHerdr, method: string) => server.requests.filter((r) => r.method === method).map((r) => r.params);

/** What the pane `pane.split` is about to create will "print": scripted as soon as the fake answers with its id. */
function scriptSplitOutput(server: FakeHerdr, output: string): void {
	server.after("pane.split", (_req, reply) => {
		const result = "result" in reply ? reply.result : undefined;
		const pane = isRecord(result) && isRecord(result.pane) ? result.pane.pane_id : undefined;
		if (typeof pane === "string") server.setReads({ ...server.reads(), [pane]: output });
	});
}

/** The pane's read as the live server serves it (fixture-shaped): the typed line at column 0, the agent's lines in pi's box. */
const GUTTERED_READ = ["❯ echo FIN", ` ${"─".repeat(80)}`, " RESULT ok-1 detalles" + " ".repeat(40), " ~/dev/pi-herdr (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n");

/** A pi agent for the fake's snapshot, as herdr reports one it just detected in that pane. */
function detectedAgent(paneId: string, status: AgentStatus): AgentInfo {
	const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha");
	if (!alpha) throw new Error("sample snapshot has no alpha");
	const { name: _name, title: _title, ...record } = alpha;
	return { ...record, pane_id: paneId, workspace_id: paneId.split(":")[0], agent_status: status };
}

/** The pane of a snapshot with that agent in it (what herdr reports once it detects one there), with the change counter herdr gives it. */
function withAgent(snapshot: SessionSnapshot, paneId: string, status: AgentStatus, seq = 7): SessionSnapshot {
	const agent = { ...detectedAgent(paneId, status), state_change_seq: seq };
	const agents = snapshot.agents.filter((a) => a.pane_id !== paneId);
	return { ...snapshot, panes: snapshot.panes.map((p) => (p.pane_id === paneId ? { ...p, agent: "pi", agent_status: status } : p)), agents: [...agents, agent] };
}

describe("herdr_run", () => {
	it("sin waitOutput: abre un own pane (split right of ESTE panel), send_text + send_keys enter, fire-and-forget; el pane queda abierto y registrado como run", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ command: "npm test" });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: false, timedOut: false, matchedLine: null });
		expect(calls(fake, "pane.split")).toEqual([{ direction: "right", cwd: "/home/kx/dev/nyx", target_pane_id: "w1:p2", focus: false }]);
		expect(calls(fake, "pane.send_text")).toEqual([{ pane_id: "w1:p3", text: "npm test" }]);
		expect(calls(fake, "pane.send_keys")).toEqual([{ pane_id: "w1:p3", keys: ["enter"] }]);
		expect(calls(fake, "pane.read")).toEqual([]);
		expect(result.text).toBe('Ran in w1:p3: npm test (fire-and-forget; use waitOutput if you need its output). Own pane w1:p3: it stays open — close it with herdr_close.');
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", topology: "pane", targetId: "w1:p3", status: "live" });
	});

	it("con waitOutput.match cumplida: la línea y la salida limpia; el own pane se cierra solo", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, CHROME_READ + "\n$ npm test\n3 passed");
		const result = await r.run({ command: "npm test", waitOutput: { match: "3 passed" } });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: true, timedOut: false, matchedLine: "3 passed", waitedMs: 0, settled: null });
		// Clean output: the pi TUI chrome (rules, statusline) is gone.
		expect(result.output).toEqual([" todo listo", " 186 passed", "$ npm test", "3 passed"]);
		expect(result.text).toBe('Ran in w1:p3: npm test\nMatched in 0 ms (substring "3 passed"): 3 passed\n\n todo listo\n 186 passed\n$ npm test\n3 passed\n\n(own pane w1:p3 closed)');
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(r.owned.find("w1:p3")).toBeUndefined();
	});

	it("con waitOutput.regex: match type regex", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ cargo build\nFinished dev [unoptimized] in 2.1s");
		const result = await r.run({ command: "cargo build", waitOutput: { regex: "^Finished .* in [0-9.]+s$", timeoutMs: 5000, lines: 10 } });
		expect(result).toMatchObject({ timedOut: false, matchedLine: "Finished dev [unoptimized] in 2.1s", output: ["$ cargo build", "Finished dev [unoptimized] in 2.1s"] });
	});

	it("NUT-57 D1: an anchored regex matches the agent's line as it arrives on the raw screen (gutter, padding, statusline around it); the read is herdr_read's and the typed line is still seen", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, GUTTERED_READ);
		const result = await r.run({ command: "echo FIN", waitOutput: { regex: "^RESULT \\S+ .*$", timeoutMs: 5000 } });
		// One poll: the read herdr_read makes (recent_unwrapped, a window wide enough for the clean lines), then the match on the cleaned line.
		expect(calls(fake, "pane.read")).toEqual([{ pane_id: "w1:p3", source: "recent_unwrapped", lines: rawWindowFor(40), strip_ansi: true, format: "text" }]);
		expect(calls(fake, "pane.wait_for_output")).toEqual([]);
		// The matched line is the clean line exactly as `output` shows it (gutter included), not a second rendering of it.
		expect(result).toMatchObject({ timedOut: false, matchedLine: " RESULT ok-1 detalles", waitedMs: 0 });
		expect(result.output).toEqual(["❯ echo FIN", " RESULT ok-1 detalles"]);
		// The typed command line counts as output: a match that is in the command itself coincides at once (the tool text warns about it).
		fake = await startFakeHerdr();
		const r2 = rig(fake);
		scriptSplitOutput(fake, GUTTERED_READ);
		const again = await r2.run({ command: "echo FIN", waitOutput: { match: "echo FIN" } });
		expect(again).toMatchObject({ timedOut: false, matchedLine: "❯ echo FIN" });
	});

	it("NUT-57 D1: the search window is the last `lines` clean lines", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ npm test\nold line\nRUN v3.0\n3 passed");
		const result = await r.run({ command: "npm test", waitOutput: { match: "old line", lines: 2, timeoutMs: 750 } });
		expect(result).toMatchObject({ timedOut: true, matchedLine: null, waitedMs: 750 });
		expect(result.output).toEqual(["RUN v3.0", "3 passed"]);
	});

	it("NUT-57 D2 + D3: a shell pane without agent keeps today's behaviour — the wait runs to the deadline (TIMEOUT, not an error), whose message points a longer wait at `monitor`", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(5000);
		scriptSplitOutput(fake, "$ npm test\nRUN v3.0\n✓ tests/a.test.ts");
		const result = await r.run({ command: "npm test", waitOutput: { match: "never appears", timeoutMs: 1500 } });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: true, timedOut: true, waitedMs: 1500, matchedLine: null, settled: null });
		expect(result.output).toEqual(["$ npm test", "RUN v3.0", "✓ tests/a.test.ts"]);
		expect(result.text).toBe(
			'Ran in w1:p3: npm test\nTIMEOUT after 1500 ms waiting for substring "never appears" — output until then (the command may still be running; for a longer wait: `monitor` over an agent launched with herdr_launch, not a synchronous wait):\n\n$ npm test\nRUN v3.0\n✓ tests/a.test.ts\n\n(own pane w1:p3 closed)',
		);
		// The state was polled all along: the pane stayed bare, so nothing ended the wait early.
		expect(calls(fake, "session.snapshot").length).toBeGreaterThanOrEqual(6);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
	});

	it("NUT-57 D2: the agent the command started in the own pane settles without the line → the wait ends there: «no match; the agent ended up <state>» with the tail, no TIMEOUT, no throw; the pane is closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(1000);
		scriptSplitOutput(fake, "❯ pi -p \"resume el ticket\"\n (pensando)\n hecho, sin la línea esperada");
		let reads = 0;
		fake.after("pane.read", (req) => {
			reads++;
			if (reads === 1) fake!.setSnapshot(withAgent(fake!.snapshot(), String(req.params.pane_id), "working"));
			if (reads === 2) fake!.setSnapshot(withAgent(fake!.snapshot(), String(req.params.pane_id), "idle"));
		});
		const result = await r.run({ command: 'pi -p "resume el ticket"', waitOutput: { regex: "^RESULT \\S+", timeoutMs: 480_000 } });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: true, timedOut: false, matchedLine: null, settled: "idle", waitedMs: 2 * POLL_MS });
		expect(result.output).toEqual(["❯ pi -p \"resume el ticket\"", " (pensando)", " hecho, sin la línea esperada"]);
		expect(result.text).toBe(
			'Ran in w1:p3: pi -p "resume el ticket"\nAfter 500 ms waiting for regex "^RESULT \\S+": no match; the agent ended up idle — output until then:\n\n❯ pi -p "resume el ticket"\n (pensando)\n hecho, sin la línea esperada\n\n(own pane w1:p3 closed)',
		);
		expect(r.owned.find("w1:p3")).toBeUndefined();
	});

	it("NUT-57 D2: a given pane whose agent works and is done, nothing matching → the wait ends at `done`; an agent idle from the start that never left idle does NOT end it (the command may not be picked up yet)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(0);
		fake.setReads({ ...fake.reads(), "w2:p1": "(compilando)\nLISTO\n(done)" });
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (req.params.pane_id !== "w2:p1") return;
			reads++;
			if (reads === 1) fake!.setStatus("w2:p1", "working");
			if (reads === 2) fake!.setStatus("w2:p1", "done");
		});
		const result = await r.run({ command: "make", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 10_000 } });
		expect(result).toMatchObject({ paneId: "w2:p1", own: false, closed: false, timedOut: false, matchedLine: null, settled: "done", waitedMs: 2 * POLL_MS });
		expect(result.output).toEqual(["(compilando)", "LISTO", "(done)"]);
		expect(result.text).toMatch(/\nAfter 500 ms waiting for substring "never appears": no match; the agent ended up done — output until then:\n\n\(compilando\)\nLISTO\n\(done\)$/);
		expect(calls(fake, "pane.close")).toEqual([]);

		// Idle before the command, idle after: no settle is read into it.
		fake = await startFakeHerdr();
		const r2 = rig(fake);
		r2.setClock(0);
		const still = await r2.run({ command: "make", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 1000 } });
		expect(still).toMatchObject({ timedOut: true, matchedLine: null, settled: null, waitedMs: 1000 });
	});

	it("review 1: an agent the command started is no settle while it was never seen working — idle at the first poll, or idle with its counter moving (no agent at the baseline: nothing to compare it against) → the wait runs to the deadline (pi may still be booting)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(0);
		scriptSplitOutput(fake, "❯ pi\n (arrancando)");
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (++reads === 1) fake!.setSnapshot(withAgent(fake!.snapshot(), String(req.params.pane_id), "idle"));
		});
		const booting = await r.run({ command: "pi", waitOutput: { match: "never appears", timeoutMs: 1000 } });
		expect(booting).toMatchObject({ timedOut: true, matchedLine: null, settled: null, waitedMs: 1000 });

		fake = await startFakeHerdr();
		const r2 = rig(fake);
		r2.setClock(0);
		scriptSplitOutput(fake, "❯ pi\n (arrancando)");
		reads = 0;
		fake.after("pane.read", (req) => {
			const paneId = String(req.params.pane_id);
			if (++reads === 1) fake!.setSnapshot(withAgent(fake!.snapshot(), paneId, "idle", 7));
			if (reads === 2) fake!.setSnapshot(withAgent(fake!.snapshot(), paneId, "idle", 8));
		});
		const moved = await r2.run({ command: "pi", waitOutput: { match: "never appears", timeoutMs: 1000 } });
		expect(moved).toMatchObject({ timedOut: true, matchedLine: null, settled: null, waitedMs: 1000 });
	});

	it("review 1: a KNOWN baseline whose counter moves while idle (it worked and finished between two polls) counts as having worked → settled idle", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(0);
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (req.params.pane_id !== "w2:p1" || ++reads !== 1) return;
			const snapshot = fake!.snapshot();
			fake!.setSnapshot(withAgent(snapshot, "w2:p1", "idle", (snapshot.agents.find((a) => a.pane_id === "w2:p1")?.state_change_seq ?? 0) + 1));
		});
		const result = await r.run({ command: "hazlo", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 600_000 } });
		expect(result).toMatchObject({ timedOut: false, matchedLine: null, settled: "idle", waitedMs: 2 * POLL_MS });
	});

	it("review 3(ii): blocked ends the wait too — an agent seen working that then blocks settles as `blocked`, and the answer says so", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(0);
		fake.setReads({ ...fake.reads(), "w2:p1": "(compilando)\n¿Apruebas el paso?" });
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (req.params.pane_id !== "w2:p1") return;
			if (++reads === 1) fake!.setStatus("w2:p1", "working");
			if (reads === 2) fake!.setStatus("w2:p1", "blocked");
		});
		const result = await r.run({ command: "make", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 600_000 } });
		expect(result).toMatchObject({ paneId: "w2:p1", own: false, closed: false, timedOut: false, matchedLine: null, settled: "blocked", waitedMs: 2 * POLL_MS });
		expect(result.text).toMatch(/no match; the agent ended up blocked — output until then:\n\n\(compilando\)\n¿Apruebas el paso\?$/);
	});

	it("keep:true → el own pane se conserva y it is still this session's (herdr_close lo cierra)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ dev server\nListening on 3000");
		const result = await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } });
		expect(result).toMatchObject({ closed: false, timedOut: false, matchedLine: "Listening on 3000" });
		expect(result.text).toMatch(/\n\n\(own pane w1:p3 kept: close it with herdr_close\)$/);
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", status: "live" });
	});

	it("pane dado: existe → se usa sin crear nada ni cerrarlo; does not exist → error que lista los panes; keep con pane dado → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// NUT-193: seated in the caller's cwd, so the admission lets it through (a pane nobody opened is reached by rule 2 only).
		const given = await r.client.splitPane({ cwd: "/home/kx/dev/nyx", targetPaneId: "w1:p1" }); // an existing pane that is nobody's own
		fake.setReads({ ...fake.reads(), [given.paneId]: "(compilando)\nHOLA\n(done)" });
		const result = await r.run({ command: "echo HOLA", pane: given.paneId, waitOutput: { match: "HOLA" } });
		expect(result).toMatchObject({ paneId: given.paneId, own: false, closed: false, matchedLine: "HOLA" });
		expect(calls(fake, "pane.split")).toHaveLength(1); // the test's own, none from herdr_run
		expect(calls(fake, "pane.close")).toEqual([]);
		await expect(r.run({ command: "ls", pane: "w9:p9" })).rejects.toThrow(/^herdr-tools: herdr_run pane "w9:p9" — does not exist; panes without an agent: /);
		expect(calls(fake, "pane.send_text")).toHaveLength(1);
		await expect(r.run({ command: "ls", pane: "w1:p2", keep: true })).rejects.toThrow(/herdr_run keep — only without pane/);
	});

	it("waitOutput con ambos (match y regex) o ninguno, o regex inválida → error ANTES de cualquier efecto", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ command: "ls", waitOutput: { match: "a", regex: "b" } })).rejects.toThrow(/herdr_run waitOutput — exactly one of match or regex \(both received\)/);
		await expect(r.run({ command: "ls", waitOutput: { timeoutMs: 5 } })).rejects.toThrow(/herdr_run waitOutput — exactly one of match or regex \(none received\)/);
		await expect(r.run({ command: "ls", waitOutput: { regex: "(" } })).rejects.toThrow(/herdr_run waitOutput.regex — invalid regex/);
		await expect(r.run({ command: "ls", waitOutput: { match: "x", timeoutMs: -1 } })).rejects.toThrow(/herdr_run waitOutput.timeoutMs — must be an integer ≥ 0/);
		await expect(r.run({ command: "ls", waitOutput: { match: "x", timeoutMs: 600_001 } })).rejects.toThrow(/herdr_run waitOutput.timeoutMs — at most 600000/);
		await expect(r.run({ command: "ls", waitOutput: { match: "x", lines: 0 } })).rejects.toThrow(/herdr_run waitOutput.lines — must be an integer ≥ 1/);
		await expect(r.run({ command: "   " })).rejects.toThrow(/herdr_run command — empty/);
		expect(calls(fake, "pane.split")).toEqual([]);
		expect(calls(fake, "pane.send_text")).toEqual([]);
	});

	it("el own pane se cierra también cuando la espera falla con otro código (pane.read → pane_not_found) y el error original viaja", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.read", { code: "pane_not_found", message: "pane w1:p3 not found" });
		await expect(r.run({ command: "ls", waitOutput: { match: "x" } })).rejects.toThrow(/^herdr-tools: herdr pane\.read: pane_not_found — pane w1:p3 not found; own pane w1:p3 closed$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
	});

	it("NUT-57 D4: the own pane already gone at the cleanup is «was already closed» — never a failed close: gone after the match (result), gone during the wait (the error carries it), the record closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ npm test\n3 passed");
		// Closed by hand right after the read that matched: the cleanup finds nothing to close.
		fake.after("pane.read", (req) => fake!.removePane(String(req.params.pane_id)));
		const result = await r.run({ command: "npm test", waitOutput: { match: "3 passed" } });
		expect(result).toMatchObject({ own: true, closed: true, timedOut: false, matchedLine: "3 passed" });
		expect(result.text).toMatch(/\n\n\(own pane w1:p3 was already closed\)$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(r.owned.find("w1:p3")).toBeUndefined();

		// The incident: gone while the wait ran. The error travels, and says the pane was already gone.
		fake = await startFakeHerdr();
		const r2 = rig(fake);
		r2.setClock(0);
		scriptSplitOutput(fake, "$ npm test\nRUN v3.0");
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (++reads === 3) fake!.removePane(String(req.params.pane_id));
		});
		await expect(r2.run({ command: "npm test", waitOutput: { match: "never appears", timeoutMs: 10_000 } })).rejects.toThrow(/^herdr-tools: herdr pane\.read: pane_not_found — pane w1:p3 not found; own pane w1:p3 was already closed$/);
		expect(r2.owned.find("w1:p3")).toBeUndefined();
	});
});

describe("herdr_run: the command never reaches the own pane (NUT-182)", () => {
	it("pane.send_text fails → the own pane is closed, its record ends, and the error names the pane as closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.send_text", { code: "pane_not_found", message: "pane w1:p3 gone" });
		await expect(r.run({ command: "ls" })).rejects.toThrow(/^herdr-tools: herdr pane\.send_text: pane_not_found — pane w1:p3 gone; own pane w1:p3 closed$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
		expect(r.owned.live()).toEqual([]);
	});

	it("pane.send_keys fails with waitOutput → the same: closed once, never twice, the record ends", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.send_keys", { code: "internal_error", message: "boom" });
		await expect(r.run({ command: "ls", waitOutput: { match: "x" } })).rejects.toThrow(/^herdr-tools: herdr pane\.send_keys: internal_error — boom; own pane w1:p3 closed$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(r.owned.live()).toEqual([]);
	});

	it("keep: true → the pane is kept, and the error names it as still open and this session's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.send_text", { code: "internal_error", message: "boom" });
		await expect(r.run({ command: "ls", keep: true })).rejects.toThrow(/^herdr-tools: herdr pane\.send_text: internal_error — boom; own pane w1:p3 is still open \(keep\) — the command was not submitted in it; close it with herdr_close$/);
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", status: "live" });
	});

	it("the close fails too → the pane stays this session's and the error says so, naming it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.send_text", { code: "internal_error", message: "boom" });
		fake.failOnce("pane.close", { code: "internal_error", message: "nope" });
		await expect(r.run({ command: "ls" })).rejects.toThrow(/^herdr-tools: herdr pane\.send_text: internal_error — boom; ⚠ the own pane w1:p3 was NOT closed — herdr pane\.close: internal_error — nope; it is still this session's: close it with herdr_close$/);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", status: "live" });
	});

	it("a given pane → nothing to close: the error travels as it came", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const given = await r.client.splitPane({ cwd: "/home/kx/dev/nyx", targetPaneId: "w1:p1" });
		fake.failOnce("pane.send_text", { code: "internal_error", message: "boom" });
		await expect(r.run({ command: "ls", pane: given.paneId })).rejects.toThrow(/^herdr-tools: herdr pane\.send_text: internal_error — boom$/);
		expect(calls(fake, "pane.close")).toEqual([]);
	});
});

describe("herdr_run on a pane that was moved with its agent (NUT-64)", () => {
	/** The fake's `beta` (w2:p1) as a pane launch of this session: a record whose agent the move renumbers. */
	function launchedBeta(r: Rig) {
		const rec = r.launches.add({ name: "beta", topology: "pane", cwd: "/tmp", createdAt: 1, prompted: true });
		r.launches.markCreated(rec, { paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2" });
		return rec;
	}
	const MOVED = /^herdr-tools: herdr_run pane "w2:p1" — MOVED w2:p1 (w1:p\d+) — the pane was moved \(herdr_layout move\); the agent beta is at w1:p\d+/;

	it("moved while waiting: the wait ends at the poll that finds the pane gone — MOVED <old> <new>, never a wait to the timeout — and the record follows when the watcher has not got there yet", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(0);
		launchedBeta(r);
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (req.params.pane_id === "w2:p1" && ++reads === 2) fake!.movePane("w2:p1", "w1");
		});
		const failure = await r.run({ command: "make", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 10_000 } }).then(
			() => undefined,
			(err: Error) => err,
		);
		expect(failure?.message).toMatch(MOVED);
		expect(failure?.message).toMatch(/; the command was typed before the move and keeps running there — wait again on that pane id$/);
		// The poll after the move found the pane gone: two pauses of the clock, not the 10 s deadline.
		expect(reads).toBe(3);
		expect(r.clockMs()).toBe(2 * POLL_MS);
		expect(r.launches.find("beta")).toMatchObject({ paneId: expect.stringMatching(/^w1:p\d+$/), previousPaneId: "w2:p1", topology: "pane" });
	});

	it("moved before the call: the pane no longer exists when the command is about to be typed — MOVED <old> <new> instead of «does not exist», nothing typed, the record followed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		launchedBeta(r);
		fake.movePane("w2:p1", "w1");
		const movedTo = fake.snapshot().agents.find((a) => a.name === "beta")!.pane_id;
		await expect(r.run({ command: "make", pane: "w2:p1", waitOutput: { match: "FIN" } })).rejects.toThrow(/^herdr-tools: herdr_run pane "w2:p1" — MOVED w2:p1 w1:p\d+ — the pane was moved \(herdr_layout move\); the agent beta is at w1:p\d+; nothing was typed — use that pane id$/);
		expect(calls(fake, "pane.send_text")).toEqual([]);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
		expect(r.launches.find("beta")).toMatchObject({ paneId: movedTo, previousPaneId: "w2:p1" });
		// Once the watcher followed, the old id is still answered MOVED — with a wait or without one.
		await expect(r.run({ command: "make", pane: "w2:p1" })).rejects.toThrow(/^herdr-tools: herdr_run pane "w2:p1" — MOVED w2:p1 w1:p\d+ — the pane was moved/);
		expect(calls(fake, "pane.send_text")).toEqual([]);
	});

	it("a pane gone that no live record explains stays as it was: «does not exist» with what exists before typing, and the wire's own error mid-wait", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// A record whose agent is gone too explains nothing.
		const rec = r.launches.add({ name: "gamma", topology: "pane", cwd: "/tmp", createdAt: 1, prompted: true });
		r.launches.markCreated(rec, { paneId: "w9:p9", tabId: "w9:t9", workspaceId: "w9" });
		await expect(r.run({ command: "ls", pane: "w9:p9", waitOutput: { match: "x" } })).rejects.toThrow(/^herdr-tools: herdr_run pane "w9:p9" — does not exist; panes without an agent: /);
		await expect(r.run({ command: "ls", pane: "w9:p9" })).rejects.toThrow(/^herdr-tools: herdr_run pane "w9:p9" — does not exist; /);
		// Mid-wait, nothing of this session's explains the pane: herdr's `pane_not_found` travels as it came (no registry entry, no MOVED).
		r.setClock(0);
		let reads = 0;
		fake.after("pane.read", (req) => {
			if (req.params.pane_id === "w2:p1" && ++reads === 2) fake!.removePane("w2:p1");
		});
		await expect(r.run({ command: "make", pane: "w2:p1", waitOutput: { match: "never appears", timeoutMs: 10_000 } })).rejects.toThrow(/^herdr-tools: herdr pane\.read: pane_not_found — /);
		expect(reads).toBe(3);
		expect(r.clockMs()).toBe(2 * POLL_MS);
	});
});
