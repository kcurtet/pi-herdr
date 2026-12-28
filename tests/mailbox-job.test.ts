import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { INTERRUPT_GRACE_MS, interruptJob, LAUNCH_RETRIES, MAILBOX_POLL_MS, queuedSendJob, type InterruptInput, type QueuedSendInput } from "../src/jobs/mailbox.ts";
import { EXIT_FAILED, EXIT_GONE, MONITOR_MAX_TTL_MS } from "../src/jobs/protocol.ts";
import { callsOf, fakeHerdrBin, removeFake, type FakeHerdrBin } from "./fake-herdr-bin.ts";

// The mailbox jobs (#63, spec D9) as shells: the queued send and the interrupt, against the fake `herdr` binary.
// Handshakes, never sleeps: the wait answers from `waits`, `agent get` from `gets` by phase, a hang writes `child`.

const fakes: FakeHerdrBin[] = [];
afterEach(() => {
	for (const f of fakes.splice(0)) removeFake(f);
});
const fake = (opts: Parameters<typeof fakeHerdrBin>[0] = {}): FakeHerdrBin => {
	const f = fakeHerdrBin(opts);
	fakes.push(f);
	return f;
};

interface Run {
	code: number;
	lines: string[];
	calls: string[];
}

const WORKING = '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"working","state_change_seq":166}}}';
const DONE = '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"done","completion_seq":167}}}';
const status = (s: string): string => `{"id":"cli:agent:get","result":{"agent":{"agent_status":"${s}"}}}`;

const queued = (overrides: Partial<QueuedSendInput> = {}): ReturnType<typeof queuedSendJob> => queuedSendJob({ paneId: "w2:p1", label: "beta", text: "[Mensaje de alpha w1:p1] cuando puedas", pollMs: 20, ...overrides });
const interrupt = (overrides: Partial<InterruptInput> = {}): ReturnType<typeof interruptJob> => interruptJob({ paneId: "w2:p1", label: "beta", text: "[Mensaje de alpha w1:p1] para ya", pollMs: 20, graceMs: 20, ...overrides });

function run(f: FakeHerdrBin, command: string): Run {
	const r = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", env: f.env() });
	return { code: r.status ?? -1, lines: r.stdout.split("\n").filter((l) => l !== ""), calls: callsOf(f) };
}

/** Without the watchdog's `agent get` probes: they race the wait in the fake's log, 0..n times. */
const probes = (c: string): boolean => c.startsWith("agent get ");

/** The job's process group id (its pid: it is spawned detached); a guard, not an assertion. */
function pgidOf(child: ChildProcess): number {
	if (child.pid === undefined) throw new Error("the job never spawned: no pid");
	return child.pid;
}

/** Resolves on `close`, not `exit`: Node may emit `exit` before the pipes' last data. */
const exited = (child: ChildProcess): Promise<string> =>
	new Promise((resolve) => {
		let text = "";
		child.stdout?.on("data", (d: Buffer) => (text += d.toString()));
		child.stderr?.on("data", (d: Buffer) => (text += d.toString()));
		child.once("close", () => resolve(text));
	});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function dead(pid: number): Promise<boolean> {
	for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10));
	return !alive(pid);
}

/** The job as pi-monitor runs it (its own process group) until its herdr child hangs in `sleep`; the pid is in `child`. */
async function spawnUntilChild(f: FakeHerdrBin, command: string): Promise<{ child: ChildProcess; herdrPid: number; out: Promise<string> }> {
	const child = spawn("/bin/sh", ["-c", command], { env: f.env(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const out = exited(child);
	const childPid = (): string => (existsSync(f.child) ? readFileSync(f.child, "utf8").trim() : "");
	for (let i = 0; i < 500 && childPid() === ""; i++) await new Promise((r) => setTimeout(r, 10));
	expect(childPid() !== "", "the fake herdr never reached its sleep").toBe(true);
	return { child, herdrPid: Number(childPid()), out };
}

describe("mailbox jobs: the shell text survives quoting", () => {
	it("a text with quotes, $, backticks, ; and # reaches agent prompt intact, and the herdr path with a space is quoted", () => {
		const f = fake({ spaced: true });
		writeFileSync(f.waits, `${WORKING}\n`);
		const text = 'di "hola" `whoami` $HOME; rm -rf / # y \\n it\'s ☃';
		const job = queued({ text, herdrBin: f.bin });
		// The binary sits under a directory with a space: the path reaches the shell quoted, as every `"$herdr"` needs it.
		expect(job.command).toContain(`herdr='${f.bin}'`);
		const r = run(f, job.command);
		expect(r.code).toBe(0);
		expect(r.lines).toEqual(["DELIVERED beta working"]);
		const calls = r.calls.filter((c) => !probes(c));
		expect(calls[0]).toBe("agent wait | w2:p1 | --until | working");
		expect(calls[1]).toBe(`agent prompt | w2:p1 | ${text} |`);
	});
});

describe("queued send job", () => {
	it("blocked → the job waits; working → DELIVERED beta working (steering) after one agent prompt, exit 0", () => {
		const f = fake();
		writeFileSync(f.waits, `${WORKING}\n`);
		const r = run(f, queued().command);
		expect(r.lines).toEqual(["DELIVERED beta working"]);
		expect(r.code).toBe(0);
		expect(r.calls.filter((c) => !probes(c)).map((c) => c.split(" | ")[0])).toEqual(["agent wait", "agent prompt"]);
	});

	it("idle|done at once (a state predicate) → DELIVERED beta done: a new turn", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		const r = run(f, queued().command);
		expect(r.lines).toEqual(["DELIVERED beta done"]);
		expect(r.code).toBe(0);
	});

	it("the receiver turns blocked before the prompt → REJECTED agent_blocked beta, exit 4, and nothing else runs", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		f.setMode("blocked");
		const r = run(f, queued().command);
		expect(r.lines).toEqual(["REJECTED agent_blocked beta"]);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.calls.filter((c) => !probes(c)).map((c) => c.split(" | ")[0])).toEqual(["agent wait", "agent prompt"]);
	});

	it("another herdr refusal of the prompt → REJECTED beta — agent prompt: <code>, exit 4", () => {
		const f = fake();
		writeFileSync(f.waits, `${WORKING}\n`);
		f.setMode("busy");
		const r = run(f, queued().command);
		expect(r.lines).toEqual(["REJECTED beta — agent prompt: agent_busy"]);
		expect(r.code).toBe(EXIT_FAILED);
	});

	it("the receiver vanishes while the job waits → GONE beta w2:p1, exit 3, and the waiting herdr dies with the job", async () => {
		const f = fake();
		// `noWaits`: gone once a wait hangs (a handshake: the watchdog sees it at its next poll).
		writeFileSync(f.noWaits, "");
		const job = queued();
		const { child, herdrPid, out } = await spawnUntilChild(f, job.command);
		const text = await out;
		expect(text.trim()).toBe("GONE beta w2:p1");
		expect(child.exitCode).toBe(EXIT_GONE);
		expect(await dead(herdrPid)).toBe(true);
	});

	it("the description names the receiver", () => {
		expect(queued().description).toBe("herdr_send → beta (w2:p1)");
	});

	it("monitorArgs: one-shot, persistent, the maximum TTL", () => {
		const job = queued();
		expect(job.monitorArgs).toEqual({ description: job.description, command: job.command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true });
	});

	it("the watchdog's default poll: 2 s", () => {
		expect(MAILBOX_POLL_MS).toBe(2_000);
		expect(queued({ pollMs: undefined }).command).toContain("poll=2");
	});

	it("agent wait refused → REJECTED names the step with herdr's answer, exit 4, nothing typed", () => {
		const f = fake();
		f.failOnce("agent.wait");
		const r = run(f, queued().command);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines).toEqual(["REJECTED beta — agent wait (exit 1): timeout"]);
		expect(r.calls.filter((c) => !probes(c)).map((c) => c.split(" | ")[0])).toEqual(["agent wait"]);
	});

	it("a receiver still launching: agent_not_ready retried until it takes the message → DELIVERED, one prompt per try", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		f.notReadyTimes(2);
		const r = run(f, queued().command);
		expect(r.lines).toEqual(["DELIVERED beta done"]);
		expect(r.code).toBe(0);
		expect(r.calls.filter((c) => c.startsWith("agent prompt")).length).toBe(3);
	});

	it(`a receiver that never finishes launching: agent_not_ready ${LAUNCH_RETRIES} times → REJECTED with that code, exit 4`, () => {
		const f = fake();
		f.setMode("launching");
		writeFileSync(f.waits, `${DONE}\n`);
		const r = run(f, queued().command);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines).toHaveLength(1);
		expect(r.lines[0]).toMatch(/^REJECTED beta — agent prompt: .*agent_not_ready/);
		expect(r.calls.filter((c) => c.startsWith("agent prompt")).length).toBe(LAUNCH_RETRIES);
	});
});

describe("interrupt job", () => {
	it("the interrupt's default grace: 5 s", () => {
		expect(INTERRUPT_GRACE_MS).toBe(5_000);
		expect(interrupt({ graceMs: undefined }).command).toContain("grace=5");
	});

	it("agent get refused (not gone) at the job's own verification → INTERRUPT_FAILED names the step and the answer, exit 4, nothing typed", () => {
		const f = fake();
		f.failOnce("agent.get");
		const r = run(f, interrupt().command);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — agent get (exit 1): socket_error"]);
		expect(steps(r)).toEqual(["agent get w2:p1"]);
	});
	/** The herdr calls in order as `verb pane key`, the watchdog's probes dropped (they are indistinguishable from step 4's `agent get` in the log; step 0's is the first call). */
	const steps = (r: Run): string[] => r.calls.filter((c, i) => i === 0 || !probes(c)).map((c) => c.split("|").map((f) => f.trim()).filter((f, i) => f !== "" || i < 2).join(" "));

	it("working → send-text, esc, grace, wait, verified done → enter: INTERRUPTED beta done, exit 0, in that order", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		writeFileSync(f.gets, `${status("working")}\n${status("done")}\n`);
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPTED beta done"]);
		expect(r.code).toBe(0);
		expect(steps(r)).toEqual(["agent get w2:p1", "pane send-text w2:p1 [Mensaje de alpha w1:p1] para ya", "pane send-keys w2:p1 esc", "agent wait w2:p1 --until idle", "pane send-keys w2:p1 enter"]);
		// Step 4 asked again (the watchdog may have probed in between too).
		expect(r.calls.filter(probes).length).toBeGreaterThanOrEqual(2);
	});

	it("settled at the job's own verification (the tool's was stale by the time the job ran) → the message as a new turn, no esc: DELIVERED beta idle, exit 0", () => {
		const f = fake();
		writeFileSync(f.gets, `${status("idle")}\n`);
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["DELIVERED beta idle"]);
		expect(r.code).toBe(0);
		expect(steps(r)).toEqual(["agent get w2:p1", "agent prompt w2:p1 [Mensaje de alpha w1:p1] para ya"]);
	});

	it("blocked at the job's own verification → INTERRUPT_FAILED says so, exit 4, nothing typed and no esc", () => {
		const f = fake();
		writeFileSync(f.gets, `${status("blocked")}\n`);
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — está bloqueado: nada tecleado, sin esc"]);
		expect(r.code).toBe(EXIT_FAILED);
		expect(steps(r)).toEqual(["agent get w2:p1"]);
	});

	it("blocked after the abort → no enter to a blocked receiver: INTERRUPT_FAILED says the message is still in the editor", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		writeFileSync(f.gets, `${status("working")}\n${status("blocked")}\n`);
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — blocked: el mensaje sigue en su editor, sin enter (solo se le envía a un receptor idle|done; con blocked, espera al humano y un enter con herdr_keys lo envía después)"]);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.calls.some((c) => c.includes("enter"))).toBe(false);
	});

	it("the esc refused by herdr → INTERRUPT_FAILED with its code, the message said to be in the editor, no wait", () => {
		const f = fake();
		writeFileSync(f.gets, `${status("working")}\n`);
		f.failOnce("pane.sendKeys");
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — pane send-keys esc (exit 1) — el mensaje quedó en su editor: pane_not_found"]);
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.calls.some((c) => c.startsWith("agent wait"))).toBe(false);
	});

	it("the send-text refused by herdr → INTERRUPT_FAILED with its code, saying nothing was typed: no esc, no wait", () => {
		const f = fake();
		writeFileSync(f.gets, `${status("working")}\n`);
		f.failOnce("pane.sendText");
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — pane send-text (exit 1) — nada tecleado: pane_not_found"]);
		expect(r.code).toBe(EXIT_FAILED);
		expect(steps(r)).toEqual(["agent get w2:p1", "pane send-text w2:p1 [Mensaje de alpha w1:p1] para ya"]);
	});

	it("the enter refused by herdr → INTERRUPT_FAILED with its code, the message said to be still in the editor (herdr_keys sends it)", () => {
		const f = fake();
		writeFileSync(f.waits, `${DONE}\n`);
		writeFileSync(f.gets, `${status("working")}\n${status("done")}\n`);
		f.failOnce("pane.sendKeys", "enter");
		const r = run(f, interrupt().command);
		expect(r.lines).toEqual(["INTERRUPT_FAILED beta — pane send-keys enter — el mensaje sigue en su editor: un enter con herdr_keys lo envía: pane_not_found"]);
		expect(r.code).toBe(EXIT_FAILED);
	});

	it("gone while it waits for the settle → GONE beta w2:p1, exit 3", async () => {
		const f = fake();
		writeFileSync(f.gets, `${status("working")}\n`);
		writeFileSync(f.noWaits, "");
		const { child, out } = await spawnUntilChild(f, interrupt().command);
		expect((await out).trim()).toBe("GONE beta w2:p1");
		expect(child.exitCode).toBe(EXIT_GONE);
	});

	it("a monitor_stop (TERM to the process group) while it waits: the job exits and its herdr child dies with it", async () => {
		const f = fake();
		writeFileSync(f.gets, `${status("working")}\n`);
		const { child, herdrPid, out } = await spawnUntilChild(f, interrupt().command);
		process.kill(-pgidOf(child), "SIGTERM");
		await out;
		expect(await dead(herdrPid)).toBe(true);
	});

	it("a TERM to the job's shell alone: its trap kills the herdr child and it exits 143 — the child is never orphaned", async () => {
		const f = fake();
		writeFileSync(f.gets, `${status("working")}\n`);
		const { child, herdrPid, out } = await spawnUntilChild(f, interrupt().command);
		child.kill("SIGTERM");
		await out;
		expect(child.exitCode).toBe(143);
		expect(await dead(herdrPid)).toBe(true);
	});

	it("the description names the interrupt", () => {
		expect(interrupt().description).toBe("herdr_send interrupt → beta (w2:p1)");
	});

	it("monitorArgs: one-shot, persistent, the maximum TTL", () => {
		const job = interrupt();
		expect(job.monitorArgs).toEqual({ description: job.description, command: job.command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true });
	});
});
