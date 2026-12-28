import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawWindowFor } from "../src/readclean.ts";
import { conventionWorktreePathFor } from "../src/intents/worktree.ts";
import { shellQuote, settleJob, type SettleJobInput } from "../src/jobs/settle.ts";
import { BLOCKED_MARKER, DEFAULT_LINES, EXIT_FAILED, EXIT_GONE, MAX_LINES, MONITOR_MAX_TTL_MS, PROTOCOL_PAUSE_MS, TAB_CLOSE_FAILED, WORKTREE_KEPT, WORKTREE_REMOVED } from "../src/jobs/protocol.ts";
import { callsOf, fakeHerdrBin, removeFake, type FakeHerdrBin } from "./fake-herdr-bin.ts";
import { MONITOR_FLUSH_MS, MONITOR_TAIL_LINES, watchOutput } from "./fake-pi-monitor.ts";

const fakes: FakeHerdrBin[] = [];
afterEach(() => {
	for (const f of fakes.splice(0)) removeFake(f);
});
const fake = (): FakeHerdrBin => {
	const f = fakeHerdrBin();
	fakes.push(f);
	return f;
};

interface Run {
	code: number;
	lines: string[];
	calls: string[];
	/** The job's stderr: pi-monitor's log of the job (what is not on a line is said here). */
	stderr: string;
}

const input = (overrides: Partial<SettleJobInput> = {}): SettleJobInput => ({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20, pauseMs: 20, ...overrides });

function run(f: FakeHerdrBin, job: ReturnType<typeof settleJob>, env: Record<string, string> = {}): Run {
	const r = spawnSync("/bin/sh", ["-c", job.command], { encoding: "utf8", env: f.env(env) });
	return { code: r.status ?? -1, lines: r.stdout.split("\n").filter((l) => l !== ""), calls: callsOf(f), stderr: r.stderr };
}

/** The job run, then its output replayed through the fake pi-monitor with the job's own monitor call: stdout, then stderr (spawnSync keeps them apart; only a worktree refusal prints to stderr). */
function watched(f: FakeHerdrBin, job: ReturnType<typeof settleJob>, at: (line: string, i: number) => number): Run & { watch: ReturnType<typeof watchOutput> } {
	const r = run(f, job);
	const output = [...r.lines, ...r.stderr.split("\n").filter((l) => l !== "")].join("\n");
	return { ...r, watch: watchOutput(job.monitorArgs, output, at, `exit ${r.code}`) };
}
/** The job's own timing (#86): a protocol line at 0, what follows it PROTOCOL_PAUSE_MS later (the job's pause, past pi-monitor's flush), then 50 ms apart. */
const pausedBurst = (_line: string, i: number): number => (i === 0 ? 0 : PROTOCOL_PAUSE_MS + (i - 1) * 50);

/** The job as pi-monitor runs it: its own process group (`detached: true`). Resolves when it has written its child's pid; `out` is the job's output once it exits (listened from the spawn: a job that ends before the test listens must not lose its exit). */
async function spawnUntilChild(f: FakeHerdrBin, job: ReturnType<typeof settleJob>, mode: string): Promise<{ child: ChildProcess; herdrPid: number; out: Promise<string> }> {
	f.setMode(mode);
	const child = spawn("/bin/sh", ["-c", job.command], { env: f.env(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const out = exited(child);
	const childPid = (): string => (existsSync(f.child) ? readFileSync(f.child, "utf8").trim() : "");
	for (let i = 0; i < 500 && childPid() === ""; i++) await new Promise((r) => setTimeout(r, 10));
	expect(childPid() !== "", "the fake herdr never reached its sleep").toBe(true);
	return { child, herdrPid: Number(childPid()), out };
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

const AGENT_LINES = 10;
const WORKING = '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"working","state_change_seq":166}}}';
const DONE_167 = '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"done","completion_seq":167}}}';

describe("settle job: the shell text survives quoting", () => {
	it("shellQuote keeps quotes, $, backticks, newlines and unicode intact through sh", () => {
		const text = 'di "hola" `whoami` $HOME \\n \n línea 2; rm -rf / && it\'s ☃';
		const r = spawnSync("sh", ["-c", `printf '%s' ${shellQuote(text)}`], { encoding: "utf8" });
		expect(r.stdout).toBe(text);
	});
});

describe("settle job: one submission, a settle, the agent's lines, the tab closed", () => {
	it("prints SETTLED <status> <name> <pane> <tab> <seq>, the latest ≤lines clean agent lines (chrome, blocked marker, blanks dropped; 500 chars each), CLOSED <tab>", () => {
		const f = fake();
		const job = settleJob(input({ task: "say READY-1", lines: 10 }));
		expect(job.description).toBe("herdr_delegate t-1 (/tmp)");
		expect(job.monitorArgs).toEqual({ description: "herdr_delegate t-1 (/tmp)", command: job.command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS });
		const r = run(f, job);
		expect(r.code).toBe(0);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 264");
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		const agentLines = r.lines.slice(1, -1);
		expect(agentLines).toHaveLength(10);
		// the LATEST 10 clean lines: the reply at the end, the TUI chrome under it dropped; the diffstat, the path and the multibyte line are replies, kept
		expect(agentLines.slice(0, 6)).toEqual([" line 10", " line 11", " line 12", " line 13", " line 14", " line 15"]);
		expect(agentLines.slice(6)).toEqual(["↑2 ↓1 src/a.ts", "~/dev/nyx/src/index.ts", ` ${"ñ".repeat(499)}`, "READY"]);
		// 500 CHARACTERS, not bytes: the multibyte line keeps whole ñ's
		expect(Buffer.byteLength(agentLines[8]!)).toBe(1 + 499 * 2);
		expect(r.lines.join("\n")).not.toMatch(/↑11k|left \(|\(main\)\$|──/);
		expect(r.calls.find((c) => c.startsWith("agent read"))).toBe("agent read | t-1 | --source | recent-unwrapped");
		expect(job.command).toContain(`--lines ${rawWindowFor(10)} 2>/dev/null`);
		expect(agentLines.join("\n")).not.toContain(BLOCKED_MARKER);
		expect(agentLines.every((l) => l.length <= 500)).toBe(true);
		expect(r.calls.map((c) => c.split(" |")[0]).slice(0, 2).sort()).toEqual(["agent get", "agent prompt"]);
		expect(r.calls.slice(2).map((c) => c.split(" |")[0])).toEqual(["agent read", "tab close"]);
		expect(r.calls.find((c) => c.startsWith("agent prompt"))).toBe("agent prompt | t-1 | say READY-1 | --wait");
	});

	it("the notice budget holds at the maximum: 12 agent lines → 14 lines, none over 500 chars", () => {
		const f = fake();
		const r = run(f, settleJob(input({ lines: MAX_LINES })));
		expect(r.lines).toHaveLength(1 + MAX_LINES + 1);
		expect(r.lines.every((l) => l.length <= 500)).toBe(true);
	});

	it("lines default to 10", () => {
		const job = settleJob(input({ lines: undefined }));
		expect(job.command).toContain(`--lines ${rawWindowFor(DEFAULT_LINES)} `);
	});
});

describe("settle job: the prompt's own refusals end the job with the tab kept", () => {
	it("agent_blocked → BLOCKED, exit 0, nothing read, nothing closed", () => {
		const f = fake();
		f.setMode("blocked");
		const r = run(f, settleJob(input()));
		expect(r).toMatchObject({ code: 0, lines: ["BLOCKED t-1 w9:p3 w9:t2"] });
		expect(r.calls.map((c) => c.split(" |")[0]).sort()).toEqual(["agent get", "agent prompt"]);
	});

	it("agent_prompt_stalled → STALLED, exit 0, tab kept", () => {
		const f = fake();
		f.setMode("stalled");
		const r = run(f, settleJob(input()));
		expect(r).toMatchObject({ code: 0, lines: ["STALLED t-1 w9:p3 w9:t2"] });
	});

	it("the prompt's own timeout → TIMEOUT with the agent's lines, the tab closed, exit 4", () => {
		const f = fake();
		f.setMode("timeout");
		const r = run(f, settleJob(input()));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(r.lines.slice(1, -1)).toHaveLength(AGENT_LINES);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
	});

	it("any other refusal → REJECTED with herdr's code, exit 4 (no worktree: no end step, the tab stays as before)", () => {
		const f = fake();
		f.setMode("busy");
		const r = run(f, settleJob(input()));
		expect(r).toMatchObject({ code: EXIT_FAILED, lines: ["REJECTED t-1 w9:p3 w9:t2 — agent_busy: the agent is working; tab kept"] });
		expect(r.calls.some((c) => /close|worktree|agent read/.test(c))).toBe(false);
	});

	it("the child goes blocked mid-turn (a tool approval): BLOCKED in today's shape, exit 0, nothing read, the tab KEPT — the human decides", () => {
		const f = fake();
		f.setMode("blocked-midturn");
		const r = run(f, settleJob(input()));
		expect(r).toMatchObject({ code: 0, lines: ["BLOCKED t-1 w9:p3 w9:t2"] });
		expect(r.calls.some((c) => c.startsWith("agent read"))).toBe(false);
		expect(r.calls.some((c) => /close/.test(c))).toBe(false);
	});
});

describe("settle job: watchdog", () => {
	it("the agent disappears while the prompt runs → prompt killed, GONE <name> <pane> <tab>, exit 3", () => {
		const f = fake();
		f.setMode("gone");
		writeFileSync(f.gone, "");
		const r = run(f, settleJob(input()));
		expect(r).toMatchObject({ code: EXIT_GONE, lines: ["GONE t-1 w9:p3 w9:t2"] });
	});

	it("a herdr under a path with a space: the watchdog still runs it (the path quoted everywhere) → GONE, exit 3", () => {
		const f = fakeHerdrBin({ spaced: true });
		fakes.push(f);
		expect(f.bin).toContain("with space/herdr");
		f.setMode("gone");
		writeFileSync(f.gone, "");
		const r = run(f, settleJob(input({ herdrBin: f.bin })));
		expect(r).toMatchObject({ code: EXIT_GONE, lines: ["GONE t-1 w9:p3 w9:t2"] });
	});

	it("a missing herdr binary → the job fails loudly, exit 4", () => {
		const f = fake();
		const r = run(f, settleJob(input()), { PATH: "/nonexistent" });
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toMatch(/^REJECTED t-1 w9:p3 w9:t2 — /);
	});

	it("the agent is gone but the prompt had already ended on its own → not GONE: the settle stands", () => {
		const f = fake();
		f.setMode("done-slow");
		writeFileSync(f.gone, "");
		const r = run(f, settleJob(input()));
		expect(r.code).toBe(0);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 9");
	});

	it("monitor_stop while the job waits: the TERM to the process group kills the job AND its herdr child — nothing remains", async () => {
		const f = fake();
		const { child, herdrPid, out } = await spawnUntilChild(f, settleJob(input()), "hang");
		process.kill(-child.pid!, "SIGTERM");
		await out;
		// the sleep that stood in for `herdr agent prompt --wait` was in the job's group: it died with it
		expect(await dead(herdrPid)).toBe(true);
	});

	it("a TERM to the job's shell alone: its trap kills the herdr child and it exits 143 — the child is never orphaned", async () => {
		const f = fake();
		const { child, herdrPid, out } = await spawnUntilChild(f, settleJob(input()), "hang");
		child.kill("SIGTERM");
		await out;
		expect(child.exitCode).toBe(143);
		expect(await dead(herdrPid)).toBe(true);
	});
});

describe("settle job: the end step closes what the launch created", () => {
	const job = (topology: "tab" | "workspace" | "pane") => settleJob(input({ topology }));

	it("topology pane → pane close <child pane>, CLOSED <pane>; never the orchestrator's own tab", () => {
		const f = fake();
		const r = run(f, job("pane"));
		expect(r.code).toBe(0);
		expect(r.lines.at(-1)).toBe("CLOSED w9:p3");
		expect(r.calls.some((c) => c.startsWith("tab close"))).toBe(false);
		expect(r.calls.find((c) => c.startsWith("pane close"))).toMatch(/^pane close \| w9:p3 /);
	});

	it.each(["tab", "workspace"] as const)("topology %s → tab close <tab>, CLOSED <tab> as before", (topology) => {
		const f = fake();
		const r = run(f, job(topology));
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.calls.find((c) => c.startsWith("tab close"))).toMatch(/^tab close \| w9:t2 /);
		expect(r.calls.some((c) => c.startsWith("pane close"))).toBe(false);
	});

	it("herdr refuses the close → TAB-CLOSE-FAILED <id> — herdr refused the close: <herdr's first answer line>, exit 1 (English, like every protocol line, #54)", () => {
		const f = fake();
		writeFileSync(f.closeFail, "");
		const r = run(f, job("tab"));
		expect(r.code).toBe(1);
		expect(r.lines.at(-1)).toBe(`${TAB_CLOSE_FAILED} w9:t2 — herdr refused the close: {"error":{"code":"tab_not_found","message":"no such tab"},"id":"cli:tab:close"}`);
	});
});

describe("settle job: the window and the text", () => {
	it("lines: 0 is clamped to 1 (the window and tail -n follow)", () => {
		const job = settleJob(input({ lines: 0 }));
		expect(job.command).toContain(`--lines ${rawWindowFor(1)} 2>/dev/null`);
		expect(job.command).toContain("tail -n 1");
	});

	it("a task that starts with - reaches herdr as the text, quoted, not as a flag", () => {
		const f = fake();
		const r = run(f, settleJob(input({ task: "- uno" })));
		expect(r.code).toBe(0);
		expect(r.calls.find((c) => c.startsWith("agent prompt"))).toBe("agent prompt | t-1 | - uno | --wait");
	});
});

describe("herdr is on the PATH of the job", () => {
	it("resolves HERDR_BIN_PATH when set, like the extension's own client", () => {
		const job = settleJob(input({ herdrBin: "/opt/herdr/bin/herdr" }));
		expect(job.command).toContain(`herdr=${shellQuote("/opt/herdr/bin/herdr")}`);
		expect(job.command).not.toContain(`herdr=${shellQuote("herdr")}`);
	});
});

describe("settle job: keep rounds", () => {
	it("keep: after a settle the tab is KEPT, the job waits for the next turn (working, then settle) and reports every round", () => {
		const f = fake();
		writeFileSync(f.waits, [WORKING, DONE_167].join("\n"));
		const job = settleJob(input({ keep: true }));
		// every round is a notice, and so is every line: pi-monitor must not fold the job into one (no untilExit, #86)
		expect(job.monitorArgs).not.toHaveProperty("untilExit");
		writeFileSync(f.noWaits, ""); // the round after the scripted ones finds nobody: the loop ends
		const r = run(f, job);
		expect(r.code).toBe(EXIT_GONE);
		expect(r.lines).toHaveLength(2 * (1 + AGENT_LINES + 1) + 1);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 264");
		expect(r.lines[11]).toBe("KEPT w9:t2");
		expect(r.lines[12]).toBe("SETTLED done t-1 w9:p3 w9:t2 167");
		expect(r.lines[23]).toBe("KEPT w9:t2");
		expect(r.lines.at(-1)).toBe("GONE t-1 w9:p3 w9:t2");
		expect(r.calls.filter((c) => c.startsWith("agent wait"))).toEqual(["agent wait | t-1 | --until | working", "agent wait | t-1 | --until | idle", "agent wait | t-1 | --until | working"]);
		expect(r.calls.filter((c) => c.startsWith("agent read"))).toHaveLength(2);
		expect(r.calls.some((c) => /close/.test(c))).toBe(false);
	});

	it("a pane launch kept names the pane, as CLOSED would", () => {
		const f = fake();
		writeFileSync(f.waits, '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"blocked"}}}');
		const r = run(f, settleJob(input({ keep: true, topology: "pane" })));
		expect(r.lines[11]).toBe("KEPT w9:p3");
	});

	it("without keep the job ends on the first settle (one notice, the tab closed)", () => {
		const f = fake();
		const job = settleJob(input());
		const r = run(f, job);
		expect(r.code).toBe(0);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.calls.some((c) => c.startsWith("agent wait"))).toBe(false);
		expect(job.command).not.toContain("while :;");
	});

	it("the child goes blocked between rounds (a human is needed): BLOCKED, the tab kept, the job ends", () => {
		const f = fake();
		writeFileSync(f.waits, '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"blocked"}}}');
		const r = run(f, settleJob(input({ keep: true })));
		expect(r.code).toBe(0);
		expect(r.lines).toHaveLength(1 + AGENT_LINES + 2);
		expect(r.lines[11]).toBe("KEPT w9:t2");
		expect(r.lines.at(-1)).toBe("BLOCKED t-1 w9:p3 w9:t2");
		expect(r.calls.filter((c) => c.startsWith("agent wait"))).toEqual(["agent wait | t-1 | --until | working"]);
		expect(r.calls.some((c) => /close/.test(c))).toBe(false);
	});

	it("the agent vanishes while a round waits for its settle → the wait killed, GONE, exit 3", async () => {
		const f = fake();
		writeFileSync(f.waits, [WORKING, "hang"].join("\n"));
		writeFileSync(f.noWaits, "");
		const r = run(f, settleJob(input({ keep: true })));
		expect(r.code).toBe(EXIT_GONE);
		expect(r.lines.at(-1)).toBe("GONE t-1 w9:p3 w9:t2");
		// the hanging wait (a 30 s sleep) was killed by the watchdog, not waited out
		expect(await dead(Number(readFileSync(f.child, "utf8").trim()))).toBe(true);
	});

	it("the clock ends a keep job too: TIMEOUT, the lines, CLOSED, exit 4 — no round follows", () => {
		const f = fake();
		writeFileSync(f.waits, WORKING);
		writeFileSync(f.clockPast, "2"); // the clock runs out during the round's second wait
		const r = run(f, settleJob(input({ keep: true, timeoutMs: 60_000 })));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 264");
		expect(r.lines[11]).toBe("KEPT w9:t2");
		expect(r.lines[12]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(r.lines.slice(13, -1)).toHaveLength(AGENT_LINES);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.calls.filter((c) => c.startsWith("agent wait"))).toEqual(["agent wait | t-1 | --until | working", "agent wait | t-1 | --until | idle"]);
	});
});

describe("settle job: the clock (timeoutMinutes)", () => {
	it("a child still working at the deadline → prompt killed, TIMEOUT <name> <pane> <tab>, its last lines, the tab closed, exit 4", async () => {
		const f = fake();
		const { herdrPid, out } = await spawnUntilChild(f, settleJob(input({ timeoutMs: 0 })), "hang");
		const lines = (await out).split("\n").filter((l) => l !== "");
		expect(lines).toHaveLength(1 + AGENT_LINES + 1);
		expect(lines[0]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(lines.at(-1)).toBe("CLOSED w9:t2");
		expect(callsOf(f).filter((c) => c.startsWith("tab close"))).toEqual(["tab close | w9:t2 |  |"]);
		expect(await dead(herdrPid)).toBe(true);
	});

	it("the child settles before the deadline → SETTLED as usual, the clock never fired", () => {
		const f = fake();
		const r = run(f, settleJob(input({ timeoutMs: 60_000 })));
		expect(r.code).toBe(0);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 264");
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
	});

	it("the deadline passes while the child is blocked (waiting for a human) → the clock is not paused for it: the child killed, TIMEOUT, the tab closed", async () => {
		const f = fake();
		// the clock is 1 s ahead when the job starts; the fake `date` jumps 1000 s once the child is blocked
		const { herdrPid, out } = await spawnUntilChild(f, settleJob(input({ timeoutMs: 1_000 })), "blocked-hang");
		const lines = (await out).split("\n").filter((l) => l !== "");
		expect(lines[0]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(lines.slice(1, -1)).toHaveLength(AGENT_LINES);
		expect(lines.at(-1)).toBe("CLOSED w9:t2");
		expect(await dead(herdrPid)).toBe(true);
	});

	it("no timeoutMinutes → no clock in the job", () => {
		expect(settleJob(input()).command).not.toContain("deadline=$(( ");
		expect(settleJob(input({ timeoutMs: 120_000 })).command).toContain("deadline=$(( $(date +%s) + 120 ))");
	});
});

/**
 * #64 (spec D7): the worktree cleanup rule at the end step. The job's shell runs the REAL git against a real
 * worktree of a scratch repository, placed at the launch's convention path: `HOME` is a scratch home for the
 * duration, so `worktreesHome()` (and so the convention) lands under it and nothing touches the user's own.
 */
describe("settle job: the worktree cleanup rule at the end step (#64)", () => {
	const realHome = process.env.HOME;
	let home: string;
	let repo: string;
	let wt: string;
	const GIT_ID = ["-c", "user.name=t64", "-c", "user.email=t64@example.com"];
	const git = (cwd: string, ...args: string[]): string => execFileSync("git", [...GIT_ID, "-C", cwd, ...args], { encoding: "utf8" }).trim();
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "herdr wt home "));
		process.env.HOME = home;
		repo = join(home, "repo");
		mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "f.txt"), "hi\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");
		wt = conventionWorktreePathFor("repo", "t-1");
		mkdirSync(join(wt, ".."), { recursive: true });
		git(repo, "worktree", "add", "-q", "-b", "t-1", wt, "main");
	});
	afterEach(() => {
		process.env.HOME = realHome;
		rmSync(home, { recursive: true, force: true });
	});
	/** A worktree launch: the agent's cwd is the checkout, the launch's ids, the base the checkout was born from, the repo and the branch (the name). */
	const wtInput = (overrides: Partial<SettleJobInput> = {}): SettleJobInput => input({ cwd: wt, topology: "workspace", worktree: { workspaceId: "w9", base: "main", repo, branch: "t-1" }, ...overrides });
	const verbs = (f: FakeHerdrBin) => callsOf(f).map((c) => c.split(" |")[0]).filter((v) => /worktree|tab /.test(v));
	/** The fake's `worktree remove` really removes the checkout (like herdr's): only then can git delete its branch. */
	const realRemoval = (f: FakeHerdrBin) => writeFileSync(f.wtReal, `${repo}\n${wt}\n`);
	const branches = () => git(repo, "branch", "--format=%(refname:short)").split("\n");

	it("clean and merged → WORKTREE_REMOVED <path> (branch <name> deleted), then CLOSED <tab>: the removal closed the workspace, so no close call follows; the branch is gone", () => {
		const f = fake();
		realRemoval(f);
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(0);
		expect(r.lines.slice(-2)).toEqual([`${WORKTREE_REMOVED} ${wt} (branch t-1 deleted)`, "CLOSED w9:t2"]);
		expect(r.lines.slice(0, -2)).toHaveLength(1 + AGENT_LINES);
		expect(callsOf(f).filter((c) => c.startsWith("worktree remove"))).toEqual(["worktree remove | --workspace | w9 |"]);
		// the workspace went with the removal (verified live, herdr 0.9.5): a `tab close` would only be refused
		expect(r.calls.some((c) => /close|tab create/.test(c))).toBe(false);
		// the checkout is gone (herdr's part) and so is its branch, with `branch -d` (the launch's undo does the same, launch.ts)
		expect(existsSync(wt)).toBe(false);
		expect(branches()).toEqual(["main"]);
	});

	it("the base is not the repo's checked-out branch: herdr removed the checkout (merged into the base), but `branch -d` refuses (not merged into HEAD) → the note carries git's first line, the branch stays, exit 0", () => {
		git(repo, "branch", "dev");
		writeFileSync(join(wt, "g.txt"), "work\n");
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "work");
		git(repo, "branch", "-f", "dev", "t-1");
		const f = fake();
		realRemoval(f);
		const r = run(f, settleJob(wtInput({ worktree: { workspaceId: "w9", base: "dev", repo, branch: "t-1" } })));
		expect(r.code).toBe(0);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.lines.at(-2)).toMatch(new RegExp(`^${WORKTREE_REMOVED} ${wt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(branch t-1 kept: (error|fatal): `));
		expect(existsSync(wt)).toBe(false);
		expect(branches()).toEqual(["dev", "main", "t-1"]);
	});

	it("REJECTED (the prompt refused with another code) on a worktree child → the end step runs anyway: WORKTREE_REMOVED <path> (branch <name> deleted), CLOSED <tab>, exit 4 — the prompt was never typed, nothing of value exists", () => {
		const f = fake();
		f.setMode("launching");
		realRemoval(f);
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines).toEqual(["REJECTED t-1 w9:p3 w9:t2 — agent_not_ready", `${WORKTREE_REMOVED} ${wt} (branch t-1 deleted)`, "CLOSED w9:t2"]);
		expect(r.calls.some((c) => c.startsWith("agent read"))).toBe(false);
		expect(branches()).toEqual(["main"]);
	});

	it("REJECTED with agent_busy on a worktree child: the agent is alive and working (someone typed in its pane before the job's prompt) → no end step: no removal, no `branch -d`, no close; the tab is kept like after BLOCKED and the line says so, exit 4", () => {
		const f = fake();
		f.setMode("busy");
		realRemoval(f);
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines).toEqual(["REJECTED t-1 w9:p3 w9:t2 — agent_busy: the agent is working; tab kept"]);
		// the fake's log: no worktree remove, no tab close, no spare tab — and the checkout and its branch are still there (no `branch -d` ran)
		expect(verbs(f)).toEqual([]);
		expect(r.calls.some((c) => c.startsWith("worktree remove") || c.startsWith("agent read"))).toBe(false);
		expect(existsSync(wt)).toBe(true);
		expect(branches()).toEqual(["main", "t-1"]);
	});

	it.each([
		["an untracked file", (w: string) => writeFileSync(join(w, "new.txt"), "x\n")],
		["a modified file", (w: string) => writeFileSync(join(w, "f.txt"), "changed\n")],
	])("dirty (%s) → WORKTREE_KEPT <path> dirty: a plain tab takes the agent's place, then its tab is closed — the workspace stays", (_what, makeDirty) => {
		const f = fake();
		makeDirty(wt);
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(0);
		expect(r.lines.slice(-2)).toEqual([`${WORKTREE_KEPT} ${wt} dirty`, "CLOSED w9:t2"]);
		expect(r.calls.some((c) => c.startsWith("worktree remove"))).toBe(false);
		// herdr closes a workspace with its last tab (verified live): the spare tab is opened BEFORE the agent's tab goes
		expect(verbs(f)).toEqual(["tab create", "tab close"]);
		expect(r.calls.find((c) => c.startsWith("tab create"))).toBe(`tab create | --workspace | w9 | --cwd`);
		expect(existsSync(wt)).toBe(true);
	});

	it("unmerged (a commit of its own) → WORKTREE_KEPT <path> unmerged, the workspace stays", () => {
		writeFileSync(join(wt, "g.txt"), "work\n");
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "work");
		const f = fake();
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(0);
		expect(r.lines.slice(-2)).toEqual([`${WORKTREE_KEPT} ${wt} unmerged`, "CLOSED w9:t2"]);
		expect(verbs(f)).toEqual(["tab create", "tab close"]);
	});

	it("merged, but its base is unknown to git → kept, the reason `git: <first stderr line>`; nothing is removed", () => {
		const f = fake();
		const r = run(f, settleJob(wtInput({ worktree: { workspaceId: "w9", base: "no-such-branch", repo, branch: "t-1" } })));
		expect(r.code).toBe(0);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.lines.at(-2)).toMatch(new RegExp(`^${WORKTREE_KEPT} ${wt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} git: fatal: `));
		expect(r.calls.some((c) => c.startsWith("worktree remove"))).toBe(false);
	});

	it("herdr refuses the removal → WORKTREE_KEPT <path> herdr: <code>, never forced (the envelope itself goes to the job's stderr, the log); the workspace stays", () => {
		const f = fake();
		writeFileSync(f.wtRemoveFail, "");
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(0);
		expect(r.lines.slice(-2)).toEqual([`${WORKTREE_KEPT} ${wt} herdr: dirty_worktree_requires_force`, "CLOSED w9:t2"]);
		expect(r.stderr).toContain('"message":"the checkout has uncommitted changes"');
		expect(r.calls.filter((c) => c.startsWith("worktree remove")).map((c) => c.trim())).toEqual(["worktree remove | --workspace | w9 |"]);
		expect(verbs(f)).toEqual(["worktree remove", "tab create", "tab close"]);
	});

	it("the spare tab cannot be created (herdr refuses the tab create) → said after the WORKTREE_KEPT line: `workspace <ws> may have closed` — the close below takes the workspace's last tab", () => {
		const f = fake();
		writeFileSync(join(wt, "new.txt"), "x\n");
		writeFileSync(f.tabCreateFail, "");
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(0);
		expect(r.lines.slice(-3)).toEqual([`${WORKTREE_KEPT} ${wt} dirty`, "workspace w9 may have closed (its spare tab was not created)", "CLOSED w9:t2"]);
		expect(verbs(f)).toEqual(["tab create", "tab close"]);
		expect(existsSync(wt)).toBe(true);
	});

	it("the notices of a 16-line settle (12 agent lines, WORKTREE_KEPT, the spare-tab note, CLOSED; #86): SETTLED as its own event, and the final notice is the tail ring — the other 15 lines; nothing lost", () => {
		const f = fake();
		writeFileSync(join(wt, "new.txt"), "x\n");
		writeFileSync(f.tabCreateFail, "");
		const { lines, watch } = watched(f, settleJob(wtInput({ lines: MAX_LINES })), pausedBurst);
		expect(lines).toHaveLength(16);
		expect(lines.slice(-3)).toEqual([`${WORKTREE_KEPT} ${wt} dirty`, "workspace w9 may have closed (its spare tab was not created)", "CLOSED w9:t2"]);
		expect(watch.notices).toEqual([{ final: false, lines: [lines[0]] }, { final: true, reason: "exit 0", lines: lines.slice(1) }]);
		expect(lines.slice(1)).toHaveLength(MONITOR_TAIL_LINES);
		// the worktree's REJECTED has the end step after it: the pause is there too
		expect(settleJob(wtInput()).command).toMatch(/REJECTED\*\) say; finish 4;;/);
	});

	it("TIMEOUT with a dirty worktree → the agent's lines, WORKTREE_KEPT <path> dirty, the tab closed (a spare tab keeps the workspace), exit 4", () => {
		const f = fake();
		f.setMode("timeout");
		writeFileSync(join(wt, "new.txt"), "x\n");
		const r = run(f, settleJob(wtInput()));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(r.lines.slice(1, -2)).toHaveLength(AGENT_LINES);
		expect(r.lines.slice(-2)).toEqual([`${WORKTREE_KEPT} ${wt} dirty`, "CLOSED w9:t2"]);
		expect(verbs(f)).toEqual(["tab create", "tab close"]);
	});

	it("BLOCKED (and STALLED) keep the worktree and the tab: no cleanup, no close, no line", () => {
		for (const mode of ["blocked", "stalled"]) {
			const f = fake();
			f.setMode(mode);
			writeFileSync(join(wt, "new.txt"), "x\n");
			const r = run(f, settleJob(wtInput()));
			expect(r.code).toBe(0);
			expect(r.lines).toEqual([`${mode === "blocked" ? "BLOCKED" : "STALLED"} t-1 w9:p3 w9:t2`]);
			expect(verbs(f)).toEqual([]);
		}
	});

	it("a cwd that is not the launch's convention path → no cleanup step at all (ours by path, never by a record)", () => {
		const f = fake();
		const job = settleJob(input({ worktree: { workspaceId: "w9", base: "main", repo, branch: "t-1" }, cwd: "/tmp" }));
		expect(job.command).not.toMatch(/WORKTREE_|worktree remove|tab create/);
		// #64: `removed` is the worktree block's own (read only there): a job without one does not even set it
		expect(job.command).not.toContain("removed=");
		const r = run(f, job);
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.lines.some((l) => l.startsWith("WORKTREE_"))).toBe(false);
		expect(verbs(f)).toEqual(["tab close"]);
		// and the other way round: the convention path without a worktree launch is nothing to clean either
		expect(settleJob(input({ cwd: wt })).command).not.toContain("worktree remove");
	});

	it("the job carries the worktree's path, workspace, base, repo and branch quoted (the temp home has a space, so every path above really has one)", () => {
		expect(wt).toContain(" ");
		const job = settleJob(wtInput({ worktree: { workspaceId: "w9", base: "main", repo, branch: "t-1" } }));
		expect(job.command).toContain(`wt=${shellQuote(wt)}`);
		expect(job.command).toContain("ws=w9");
		expect(job.command).toContain("base=main");
		expect(job.command).toContain(`\nrepo=${shellQuote(repo)}\n`);
		expect(job.command).toContain("\nbranch=t-1\n");
	});
});

describe("settle job: the notices, as pi-monitor (≥ aa0f9d5) delivers them (#86)", () => {
	/** A burst with no pause: what the job prints after a protocol line nothing follows. */
	const burst = (_line: string, i: number) => i * 50;
	const SETTLED = "SETTLED done t-1 w9:p3 w9:t2 264";

	it("the monitor call carries no `untilExit`: every line is an event, the final notice carries the tail", () => {
		expect(settleJob(input()).monitorArgs).not.toHaveProperty("untilExit");
	});

	it("the pause after a protocol line that more lines follow (`say`, `kept`): 2.5 s by default — past pi-monitor's 2 s flush — and 0.02 s when the tests shorten it", () => {
		expect(PROTOCOL_PAUSE_MS).toBeGreaterThan(MONITOR_FLUSH_MS);
		const command = settleJob(input({ pauseMs: undefined })).command;
		expect(command).toContain("pause=2.5");
		expect(command).toContain("say() { echo \"$line\"; sleep \"$pause\"; }");
		expect(command).toContain("kept() { echo 'KEPT w9:t2'; sleep \"$pause\"; }");
		expect(command).toMatch(/SETTLED\*\) say; agent_lines; return;;/);
		expect(command).toMatch(/TIMEOUT\*\) say; agent_lines; finish 4;;/);
		// nothing follows these: the exit delivers the line in the final notice (REJECTED without a worktree: no end step)
		expect(command).toMatch(/REJECTED\*\) echo "\$line"; exit 4;;/);
		expect(command).toMatch(/GONE\*\) echo "\$line"; exit 3;;/);
		expect(command).toMatch(/BLOCKED\* \| STALLED\*\) echo "\$line"; exit 0;;/);
		expect(settleJob(input()).command).toContain("pause=0.02");
	});

	it.each([{ n: DEFAULT_LINES, total: 12 }, { n: MAX_LINES, total: 14 }])("a settle in one burst after the pause ($n agent lines → $total lines): TWO notices — SETTLED as its own event, then the final one with the whole tail", ({ n, total }) => {
		const { code, lines, watch } = watched(fake(), settleJob(input({ lines: n })), pausedBurst);
		expect(code).toBe(0);
		expect(lines).toHaveLength(total);
		expect(watch.notices).toEqual([{ final: false, lines: [SETTLED] }, { final: true, reason: "exit 0", lines: [SETTLED, ...lines.slice(1, -1), "CLOSED w9:t2"] }]);
	});

	it("a 24-line settle (keep: a round, then the clock in the next turn): every protocol line went out as its own event — SETTLED, TIMEOUT — and the first round's tail between them; the final notice is the tail ring, lines 10–24: the reply's end, KEPT, TIMEOUT, the second reply, CLOSED; nothing lost", () => {
		const f = fake();
		writeFileSync(f.waits, WORKING);
		writeFileSync(f.clockPast, "2"); // the clock runs out during the second round's second wait
		// round 1 under the job's timing; the next turn (herdr_send) came 10 minutes later, its settle under the same timing
		const at = (_line: string, i: number) => (i < 12 ? pausedBurst(_line, i) : 600_000 + pausedBurst(_line, i - 12));
		const { code, lines, watch } = watched(f, settleJob(input({ keep: true, timeoutMs: 60_000 })), at);
		expect(code).toBe(EXIT_FAILED);
		expect(lines).toHaveLength(24);
		expect(watch.notices).toEqual([{ final: false, lines: [lines[0]] }, { final: false, lines: lines.slice(1, 12) }, { final: false, lines: [lines[12]] }, { final: true, reason: `exit ${EXIT_FAILED}`, lines: lines.slice(9) }]);
		const last = watch.notices[3]!;
		expect(last.lines).toHaveLength(MONITOR_TAIL_LINES);
		expect(last.lines.slice(0, 3)).toEqual([lines[9], lines[10], "KEPT w9:t2"]);
		expect(last.lines[3]).toBe("TIMEOUT t-1 w9:p3 w9:t2");
		expect(last.lines.slice(4, -1)).toHaveLength(AGENT_LINES);
		expect(last.lines.at(-1)).toBe("CLOSED w9:t2");
	});

	it("a 25-line settle (keep: two rounds, then GONE): SETTLED went out as its own event twice, each round's tail after it; the final notice is lines 11–25 — the first reply's end, KEPT, the second SETTLED, its reply, KEPT, GONE", () => {
		const f = fake();
		writeFileSync(f.waits, [WORKING, DONE_167].join("\n"));
		writeFileSync(f.noWaits, ""); // the round after the scripted ones finds nobody: the loop ends
		// round 1 under the job's timing; the next turn (herdr_send) came 10 minutes later, its round under the same timing; GONE followed its KEPT at once
		const at = (_line: string, i: number) => (i < 12 ? pausedBurst(_line, i) : 600_000 + pausedBurst(_line, i - 12));
		const { code, lines, watch } = watched(f, settleJob(input({ keep: true })), at);
		expect(code).toBe(EXIT_GONE);
		expect(lines).toHaveLength(25);
		expect(lines[12]).toBe("SETTLED done t-1 w9:p3 w9:t2 167");
		expect(watch.notices).toEqual([{ final: false, lines: [lines[0]] }, { final: false, lines: lines.slice(1, 12) }, { final: false, lines: [lines[12]] }, { final: true, reason: `exit ${EXIT_GONE}`, lines: lines.slice(10) }]);
		const last = watch.notices[3]!;
		expect(last.lines).toHaveLength(MONITOR_TAIL_LINES);
		expect(last.lines.slice(0, 3)).toEqual([lines[10], "KEPT w9:t2", lines[12]]);
		expect(last.lines.slice(3, -2)).toEqual(lines.slice(13, 23));
		expect(last.lines.slice(-2)).toEqual(["KEPT w9:t2", "GONE t-1 w9:p3 w9:t2"]);
	});

	it.each([
		["blocked", "BLOCKED t-1 w9:p3 w9:t2", 0, undefined],
		["stalled", "STALLED t-1 w9:p3 w9:t2", 0, undefined],
		["gone", "GONE t-1 w9:p3 w9:t2", EXIT_GONE, "gone"],
		["rejected (busy)", "REJECTED t-1 w9:p3 w9:t2 — agent_busy: the agent is working; tab kept", EXIT_FAILED, undefined],
	] as const)("a %s end: one notice, the final one, carrying the line", (mode, line, code, gone) => {
		const f = fake();
		f.setMode(mode === "rejected (busy)" ? "busy" : mode);
		if (gone) writeFileSync(f.gone, ""); // the watchdog's agent get answers gone too
		const { watch } = watched(f, settleJob(input()), burst);
		expect(watch.notices).toEqual([{ final: true, reason: `exit ${code}`, lines: [line] }]);
	});
});
