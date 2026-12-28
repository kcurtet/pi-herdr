import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rawWindowFor } from "../src/readclean.ts";
import { agentWatchJob, paneWatchJob, type WatchJob } from "../src/jobs/watch.ts";
import { EXIT_FAILED, EXIT_GONE } from "../src/jobs/protocol.ts";

/** `true` while a process with that pid exists (a survived wait), `false` once it is gone (reaped). */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const tmpDirs: string[] = [];
afterEach(() => {
	// A wait the job failed to kill (a leaking job) never outlives its test: killed here, after the assertion saw it.
	for (const d of tmpDirs.splice(0)) {
		const pids = join(d, "wait-pids");
		if (existsSync(pids)) for (const p of readFileSync(pids, "utf8").split("\n").map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0)) {
			try {
				process.kill(p, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
		rmSync(d, { recursive: true, force: true });
	}
});

/**
 * A fake `herdr` on the PATH (sh) for the watch jobs: every call is logged; the agent's state and the
 * pane's foreground live in files the test flips (`setState`, `setFg`, `noStatus`), and the fake's `wait` /
 * `wait-output` poll those files (bounded, so a job that never ends cannot hang the suite; `FAKE_BOUND`
 * lifts the bound, `FAKE_WO_HOLD` makes `wait-output` not notice a closed pane — as the real herdr, which
 * never exits on a vanished target) — the handshakes of jobs.test.ts, no sleeps in the tests. Every `wait`
 * and `wait-output` writes its pid to `wait-pids`: a test asserts that the job's kill reached that process.
 */
function fakeHerdr(): {
	bin: string;
	log: string;
	setState(state: string): void;
	setFg(fg: string): void;
	matches(line: string): void;
	gone(): void;
	/** From now on every agent envelope lacks `agent_status` (a wait that ends well with nothing to report). */
	noStatus(): void;
	/** The pids of the fake's `agent wait` / `pane wait-output` calls so far. */
	waitPids(): number[];
	/** The calls logged so far. */
	calls(): string[];
	/** Resolves when the fake has logged `count` calls starting with `prefix` (bounded). */
	untilCalled(prefix: string, count?: number): Promise<void>;
	env: Record<string, string>;
} {
	const dir = mkdtempSync(join(tmpdir(), "watch-job-"));
	tmpDirs.push(dir);
	const log = join(dir, "calls.log");
	const state = join(dir, "state");
	const fg = join(dir, "fg");
	const gone = join(dir, "gone");
	const noStatus = join(dir, "no-status");
	const match = join(dir, "match");
	const bin = join(dir, "herdr");
	writeFileSync(state, "working");
	writeFileSync(fg, "busy");
	const env = { FAKE_LOG: log, FAKE_STATE: state, FAKE_FG: fg, FAKE_GONE: gone, FAKE_NO_STATUS: noStatus, FAKE_MATCH: match };
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'echo "$*" >> "$FAKE_LOG"',
			'state() { cat "$FAKE_STATE" 2>/dev/null; }',
			// the --until values of a wait, one per line
			'untils() { prev=""; for a in "$@"; do if [ "$prev" = "--until" ]; then echo "$a"; fi; prev="$a"; done; }',
			// the agent's envelope: completion_seq only once it settled (as herdr)
			'agent_envelope() { if [ -f "$FAKE_NO_STATUS" ]; then printf \'{"id":"cli:agent:%s","result":{"agent":{"name":"t-1","pane_id":"w9:p3"}},"type":"agent_info"}\\n\' "$1"; return; fi; s=$(state); seq=null; case "$s" in idle|done|blocked) if [ -f "$FAKE_SETTLED" ]; then seq=264; fi;; esac; printf \'{"id":"cli:agent:%s","result":{"agent":{"agent_status":"%s","name":"t-1","pane_id":"w9:p3","state_change_seq":10,"completion_seq":%s}},"type":"agent_info"}\\n\' "$1" "$s" "$seq"; }',
			'case "$1 $2" in',
			'  "agent get")',
			'    if [ -f "$FAKE_GONE" ]; then echo \'{"error":{"code":"agent_not_found","message":"agent target gone"}}\' >&2; exit 1; fi',
			'    agent_envelope get; exit 0;;',
			'  "agent wait")',
			'    echo $$ >> "$FAKE_WAIT_PIDS"',
			'    untils "$@" > "$FAKE_UNTILS"; i=0',
			'    until grep -qx "$(state)" "$FAKE_UNTILS" 2>/dev/null || [ "$i" -ge "${FAKE_BOUND:-500}" ]; do sleep 0.01; i=$((i + 1)); done',
			'    if ! grep -qx "$(state)" "$FAKE_UNTILS" 2>/dev/null; then echo \'{"error":{"code":"timeout","message":"test bound"}}\' >&2; exit 1; fi',
			'    agent_envelope wait; exit 0;;',
			'  "agent read")',
			'    printf " todo listo\\n\\n 186 passed\\n"',
			'    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do printf " line %s\\n" "$i"; done',
			`    printf '%s\\n' 'READY' '${"─".repeat(16)}' '~/dev/x (main)$' '↑11k ↓5 R768 CH6% $0.015 1.0%/1.0M (auto)   (zai) glm-5.4 • high'`,
			'    exit 0;;',
			'  "pane process-info")',
			'    case "$(cat "$FAKE_FG" 2>/dev/null)" in',
			// refused for another reason: its own error envelope on stderr, a non-zero exit (as herdr on a socket error)
			'      refused) echo \'{"error":{"code":"socket_error","message":"herdr: the socket is gone"}}\' >&2; exit 1;;',
			'      gone) echo \'{"error":{"code":"pane_not_found","message":"pane not found"}}\' >&2; exit 1;;',
			'      busy) info=\'{"foreground_process_group_id":500,"foreground_processes":[{"argv":["curl"],"cmdline":"curl -o","name":"curl","pid":500}],"pane_id":"w9:p3","shell_pid":100}\';;',
			'      agent) info=\'{"foreground_process_group_id":700,"foreground_processes":[{"argv":["pi"],"name":"pi","pid":700},{"argv":["node"],"name":"node watchdog","pid":701}],"pane_id":"w9:p3","shell_pid":100}\';;',
			'      shell) info=\'{"foreground_process_group_id":100,"foreground_processes":[{"argv":["zsh"],"name":"zsh","pid":100}],"pane_id":"w9:p3","shell_pid":100}\';;',
			'      noshell-busy) info=\'{"foreground_process_group_id":500,"foreground_processes":[{"argv":["curl"],"name":"curl","pid":500}],"pane_id":"w9:p3"}\';;',
			'      noshell-empty) info=\'{"foreground_process_group_id":100,"foreground_processes":[],"pane_id":"w9:p3"}\';;',
			'    esac',
			'    printf \'{"id":"cli:pane:process_info","result":{"process_info":%s,"type":"pane_process_info"}}\\n\' "$info"; exit 0;;',
			'  "pane wait-output")',
			'    hold=${FAKE_WO_HOLD:-0}',
			// held: the wait does not notice the closed pane (as the real herdr on a vanished target) — only the job's kill can end it
			'    if [ "$hold" != 1 ] && [ "$(cat "$FAKE_FG" 2>/dev/null)" = gone ]; then echo \'{"error":{"code":"pane_not_found","message":"pane w9:p3 not found"}}\' >&2; exit 1; fi',
			'    echo $$ >> "$FAKE_WAIT_PIDS"',
			'    i=0; until [ "$hold" != 1 ] && [ "$(cat "$FAKE_FG" 2>/dev/null)" = gone ] || [ -f "$FAKE_MATCH" ] || [ "$i" -ge "${FAKE_BOUND:-500}" ]; do sleep 0.01; i=$((i + 1)); done',
			'    if [ ! -f "$FAKE_MATCH" ]; then echo \'{"error":{"code":"timeout","message":"test bound"}}\' >&2; exit 1; fi',
			'    printf \'{"id":"cli:pane:wait-output","result":{"matched_line":"%s","pane_id":"w9:p3","read":{"format":"text","pane_id":"w9:p3","text":"x"},"revision":0,"type":"output_matched"}}\\n\' "$(cat "$FAKE_MATCH")"; exit 0;;',
			'  "pane read")',
			'    printf \'  %s 100[##############] 100%%\\n\' "100.0M"',
			'    printf \'%s\\n\' \' ~/dev/x (main)$\' \'\' \'│\' \'fin\'',
			'    exit 0;;',
			'esac',
			'echo "unexpected $*" >&2; exit 9',
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	const env_ = { ...env, FAKE_UNTILS: join(dir, "untils"), FAKE_SETTLED: join(dir, "settled"), FAKE_WAIT_PIDS: join(dir, "wait-pids"), PATH: `${dir}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "" };
	const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
	return {
		bin,
		log,
		calls,
		env: env_,
		setState: (s) => {
			writeFileSync(state, s);
			if (s === "done" || s === "idle") writeFileSync(join(dir, "settled"), "");
		},
		setFg: (f) => writeFileSync(fg, f),
		matches: (line) => writeFileSync(match, line),
		gone: () => writeFileSync(gone, ""),
		noStatus: () => writeFileSync(noStatus, ""),
		waitPids: () => {
			const f = join(dir, "wait-pids");
			return existsSync(f) ? readFileSync(f, "utf8").split("\n").map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0) : [];
		},
		untilCalled: async (prefix, count = 1) => {
			const seen = () => calls().filter((c) => c.startsWith(prefix)).length;
			for (let i = 0; i < 1000 && seen() < count; i++) await new Promise((r) => setTimeout(r, 10));
			if (seen() < count) throw new Error(`the fake never logged "${prefix}" x${count}`);
		},
	};
}

interface Run {
	code: number;
	lines: string[];
	calls: string[];
}

function runSync(fake: ReturnType<typeof fakeHerdr>, job: WatchJob, env: Record<string, string> = {}): Run {
	const r = spawnSync("/bin/sh", ["-c", job.command], { encoding: "utf8", env: { ...fake.env, ...env } });
	return { code: r.status ?? -1, lines: r.stdout.split("\n").filter((l) => l !== ""), calls: existsSync(fake.log) ? readFileSync(fake.log, "utf8").trim().split("\n").filter(Boolean) : [] };
}

/** A job started in the background: `waitLine` resolves when stdout holds `needle` (bounded), `exit` when the job ended (its code). */
function start(fake: ReturnType<typeof fakeHerdr>, job: WatchJob, env: Record<string, string> = {}): { child: ChildProcess; out: string; waitLine(needle: string, count?: number): Promise<void>; exit(): Promise<number | null>; stop(): void } {
	const child = spawn("/bin/sh", ["-c", job.command], { env: { ...fake.env, ...env } });
	const h: { child: ChildProcess; out: string; waitLine(needle: string, count?: number): Promise<void>; exit(): Promise<number | null>; stop(): void } = { child, out: "", async waitLine(needle: string, count = 1) {
		for (let i = 0; i < 1000 && h.out.split(needle).length - 1 < count; i++) {
			if (child.exitCode !== null) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		if (h.out.split(needle).length - 1 < count) throw new Error(`the job never printed "${needle}": ${h.out}`);
	},
	exit(): Promise<number | null> {
		return new Promise((resolve) => {
			if (child.exitCode !== null) resolve(child.exitCode);
			else child.on("exit", (code) => resolve(code));
		});
	},
	stop() {
		child.kill("SIGKILL");
	}};
	child.stdout!.on("data", (d: Buffer) => {
		h.out += d.toString("utf8");
	});
	return h;
}

const agent = (extra: Partial<Parameters<typeof agentWatchJob>[0]> = {}) => agentWatchJob({ name: "t-1", paneId: "w9:p3", herdrBin: "herdr", pollMs: 20, ...extra });
const pane = (extra: Partial<Parameters<typeof paneWatchJob>[0]> = {}) => paneWatchJob({ paneId: "w9:p3", herdrBin: "herdr", pollMs: 20, ...extra });
const kinds = (calls: string[]) => calls.map((c) => c.split(" ").slice(0, 2).join(" "));

describe("watch job builders: shape", () => {
	it("an agent: description names the agent, the target of the herdr calls is its pane (stable), one-shot under untilExit with pi-monitor's maximum ttl", () => {
		const job = agent({ herdrBin: "/opt/herdr/bin/herdr" });
		expect(job.description).toBe("herdr_watch t-1 (w9:p3)");
		expect(job.monitorArgs).toEqual({ description: "herdr_watch t-1 (w9:p3)", command: job.command, persistent: true, ttl_ms: 604_800_000, untilExit: true });
		expect(job.command).toContain("/opt/herdr/bin/herdr agent get w9:p3");
		expect(job.command).toContain(`agent read w9:p3 --source recent-unwrapped --lines ${rawWindowFor(10)}`);
		expect(job.command).not.toMatch(/\nherdr /);
		// a path that is not a plain word is quoted
		expect(agent({ herdrBin: "/opt/my herdr/herdr" }).command).toContain("'/opt/my herdr/herdr' agent get w9:p3");
	});

	it("keep: every line is an event (no untilExit), the job never exits by itself", () => {
		expect(agent({ keep: true }).monitorArgs.untilExit).toBe(false);
		expect(pane({ keep: true }).monitorArgs.untilExit).toBe(false);
	});

	it("herdrBin omitted → `herdr` on the PATH (as the settle job), not a TypeError at build: both builders run", () => {
		const fake = fakeHerdr();
		fake.setState("idle");
		const a = runSync(fake, agentWatchJob({ name: "t-1", paneId: "w9:p3", pollMs: 20 }));
		expect(a).toMatchObject({ code: 0, lines: ["IDLE t-1 idle"] });
		expect(kinds(a.calls)).toEqual(["agent get"]);
		fake.setFg("shell");
		const p = runSync(fake, paneWatchJob({ paneId: "w9:p3", pollMs: 20 }));
		expect(p).toMatchObject({ code: 0, lines: ["IDLE w9:p3"] });
		expect(kinds(p.calls).slice(-1)).toEqual(["pane process-info"]);
	});

	it("a pane: description names the pane; the read is the pane's", () => {
		const job = pane();
		expect(job.description).toBe("herdr_watch pane w9:p3");
		expect(job.command).toContain("pane read w9:p3 --source recent-unwrapped");
		expect(job.command).not.toContain("agent ");
	});

	it("keep with match: the builder refuses it itself (not only the intent) — no job that would exit after its MATCH", () => {
		expect(() => pane({ keep: true, match: { type: "substring", value: "FIN" } })).toThrow(/keep with match/);
		expect(() => pane({ keep: true, match: { type: "regex", value: "^FIN$" } })).toThrow(/keep with match/);
	});
});

describe("agent watch, one-shot", () => {
	it.each(["idle", "done", "blocked"])("already %s at start → IDLE t-1 <state>, exit 0: no wait, nothing read (a settle is never fabricated)", async (state) => {
		const fake = fakeHerdr();
		fake.setState(state);
		const r = runSync(fake, agent());
		expect(r).toMatchObject({ code: 0, lines: [`IDLE t-1 ${state}`] });
		expect(kinds(r.calls)).toEqual(["agent get"]);
	});

	it("unknown at start → IDLE t-1 unknown: nothing is waited that cannot match", async () => {
		const fake = fakeHerdr();
		fake.setState("unknown");
		const r = runSync(fake, agent());
		expect(r).toMatchObject({ code: 0, lines: ["IDLE t-1 unknown"] });
	});

	it("working at start → the settle is waited under the watchdog → SETTLED done t-1 w9:p3 264 + the latest clean lines, exit 0", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent());
		await fake.untilCalled("agent wait");
		expect(readFileSync(fake.log, "utf8")).toContain("agent wait w9:p3 --until idle --until done --until blocked");
		await fake.untilCalled("agent get");
		fake.setState("done");
		await h.waitLine("SETTLED done t-1 w9:p3 264");
		await h.exit();
		const lines = h.out.split("\n").filter((l) => l !== "");
		expect(lines[0]).toBe("SETTLED done t-1 w9:p3 264");
		// the same reading as the settle job: the latest 10 clean lines, chrome dropped, 500 chars each
		expect(lines).toHaveLength(11);
		expect(lines.slice(-4)).toEqual([" line 13", " line 14", " line 15", "READY"]);
		expect(h.out).not.toMatch(/↑11k|\(main\)\$|──/);
	});

	it("blocked after working → SETTLED blocked t-1 w9:p3 - (no completion_seq): observed, so a settle", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent());
		await fake.untilCalled("agent wait");
		fake.setState("blocked");
		await h.waitLine("SETTLED blocked t-1 w9:p3 -");
		await h.exit();
		expect(h.child.exitCode).toBe(0);
	});

	it("the agent vanishes while the wait runs → the wait is killed, GONE t-1 w9:p3, exit 3", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent());
		await fake.untilCalled("agent wait");
		await fake.untilCalled("agent get");
		fake.gone();
		await h.waitLine("GONE t-1 w9:p3");
		await h.exit();
		expect(h.child.exitCode).toBe(EXIT_GONE);
	});

	it("the agent vanishes under a wait that never ends by itself (as the real herdr) → the kill reaches the wait: no fake `agent wait` survives GONE", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent(), { FAKE_BOUND: "1000000000" });
		await fake.untilCalled("agent wait");
		await fake.untilCalled("agent get");
		const pid = fake.waitPids()[0];
		expect(pid).toBeGreaterThan(0);
		expect(alive(pid)).toBe(true);
		fake.gone();
		await h.waitLine("GONE t-1 w9:p3");
		await h.exit();
		expect(h.child.exitCode).toBe(EXIT_GONE);
		// the process the job killed is the herdr call itself, not a wrapper around it (an orphaned wait lives forever)
		expect(alive(pid)).toBe(false);
	});

	it("already gone at start → GONE t-1 w9:p3, exit 3", () => {
		const fake = fakeHerdr();
		fake.gone();
		const r = runSync(fake, agent());
		expect(r).toMatchObject({ code: EXIT_GONE, lines: ["GONE t-1 w9:p3"] });
	});

	it("herdr cannot be run → FAILED t-1 w9:p3 — <its stderr>, exit 4", () => {
		const fake = fakeHerdr();
		const r = runSync(fake, agent({ herdrBin: "/nonexistent/herdr" }));
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toMatch(/^FAILED t-1 w9:p3 — /);
	});

	it("lines: the window and tail follow; the maximum is 12", () => {
		expect(agent({ lines: 12 }).command).toContain(`--lines ${rawWindowFor(12)}`);
		expect(agent({ lines: 40 }).command).toContain("tail -n 12");
	});
});

describe("agent watch, keep", () => {
	it("idle at start → waits for working, then the settle, prints, and waits for the next turn — whatever the state at start", async () => {
		const fake = fakeHerdr();
		fake.setState("idle");
		const h = start(fake, agent({ keep: true }));
		await fake.untilCalled("agent wait w9:p3 --until working");
		expect(h.out).toBe("");
		fake.setState("working");
		await fake.untilCalled("agent wait w9:p3 --until idle");
		fake.setState("done");
		await h.waitLine("SETTLED done t-1 w9:p3 264");
		// the loop: back to waiting for the next turn, no exit
		await fake.untilCalled("agent get");
		expect(h.child.exitCode).toBeNull();
		await fake.untilCalled("agent wait w9:p3 --until working", 2);
		expect(readFileSync(fake.log, "utf8").match(/agent wait w9:p3 --until working/g)).toHaveLength(2);
		h.stop();
	});

	it("every settle is printed until stopped: two rounds", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent({ keep: true }));
		await fake.untilCalled("agent wait w9:p3 --until idle");
		fake.setState("done");
		await h.waitLine("SETTLED done t-1 w9:p3 264");
		await fake.untilCalled("agent wait w9:p3 --until working", 2);
		fake.setState("working");
		await fake.untilCalled("agent wait w9:p3 --until idle", 2);
		fake.setState("done");
		await h.waitLine("SETTLED done t-1 w9:p3 264", 2);
		expect(h.out.match(/SETTLED done/g)).toHaveLength(2);
		h.stop();
	});

	it("gone between rounds → GONE, exit 3", async () => {
		const fake = fakeHerdr();
		const h = start(fake, agent({ keep: true }));
		await fake.untilCalled("agent wait w9:p3 --until idle");
		fake.setState("done");
		await h.waitLine("SETTLED done");
		await fake.untilCalled("agent wait w9:p3 --until working", 2);
		fake.gone();
		await h.waitLine("GONE t-1 w9:p3");
		await h.exit();
		expect(h.child.exitCode).toBe(EXIT_GONE);
	});

	it("a wait that ends by itself with exit 0 but an envelope without agent_status → FAILED t-1 w9:p3 — agent wait: <its first line>, exit 4: no settle is fabricated from it, nothing read", async () => {
		const fake = fakeHerdr();
		// keep: `--until working` is matched at once by the working state; the settle wait after it returns the envelope report() reads
		fake.noStatus();
		const h = start(fake, agent({ keep: true }));
		await fake.untilCalled("agent wait w9:p3 --until idle");
		fake.setState("done");
		await h.waitLine("FAILED t-1 w9:p3 — agent wait: ");
		await h.exit();
		expect(h.out.split("\n").filter((l) => l !== "")).toEqual(['FAILED t-1 w9:p3 — agent wait: {"id":"cli:agent:wait","result":{"agent":{"name":"t-1","pane_id":"w9:p3"}},"type":"agent_info"}']);
		expect(h.child.exitCode).toBe(EXIT_FAILED);
	});
});

describe("pane watch: the predicate «the command has ended»", () => {
	it("already at its prompt at start → IDLE w9:p3, exit 0, nothing read", () => {
		const fake = fakeHerdr();
		fake.setFg("shell");
		const r = runSync(fake, pane());
		expect(r).toMatchObject({ code: 0, lines: ["IDLE w9:p3"] });
		expect(kinds(r.calls)).toEqual(["pane process-info"]);
	});

	it("a download runs → polled until the shell holds the foreground again → DONE w9:p3 + the last clean lines, exit 0", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane());
		await fake.untilCalled("pane process-info");
		expect(h.out).toBe("");
		fake.setFg("shell");
		await h.waitLine("DONE w9:p3");
		await h.exit();
		const lines = h.out.split("\n").filter((l) => l !== "");
		expect(lines).toEqual(["DONE w9:p3", "  100.0M 100[##############] 100%", "fin"]);
		expect(h.child.exitCode).toBe(0);
		expect(readFileSync(fake.log, "utf8").match(/pane process-info --pane w9:p3/g)!.length).toBeGreaterThanOrEqual(2);
	});

	it("no shell_pid and no foreground process at all → nothing runs there: the shell holds the foreground (IDLE), exit 0", () => {
		const fake = fakeHerdr();
		fake.setFg("noshell-empty");
		const r = runSync(fake, pane());
		expect(r).toMatchObject({ code: 0, lines: ["IDLE w9:p3"] });
		expect(kinds(r.calls)).toEqual(["pane process-info"]);
	});

	it("no shell_pid but a foreground process present → busy (never IDLE): DONE w9:p3 once it leaves", async () => {
		const fake = fakeHerdr();
		fake.setFg("noshell-busy");
		const h = start(fake, pane());
		await fake.untilCalled("pane process-info");
		expect(h.out).toBe("");
		fake.setFg("noshell-empty");
		await h.waitLine("DONE w9:p3");
		await h.exit();
		expect(h.child.exitCode).toBe(0);
	});

	it("an agent pane (several foreground pids in one process group) is busy, never IDLE: DONE only when the shell is back", async () => {
		const fake = fakeHerdr();
		fake.setFg("agent");
		const h = start(fake, pane());
		await fake.untilCalled("pane process-info", 3);
		expect(h.out).toBe("");
		fake.setFg("shell");
		await h.waitLine("DONE w9:p3");
		h.stop();
	});

	it("the pane is closed while a command runs → GONE w9:p3, exit 3", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane());
		await fake.untilCalled("pane process-info");
		fake.setFg("gone");
		await h.waitLine("GONE w9:p3");
		await h.exit();
		expect(h.child.exitCode).toBe(EXIT_GONE);
	});

	it("pane process-info refused for another reason (its own error, not pane_not_found) → FAILED w9:p3 — pane process-info (exit 1): <its code>, exit 4, nothing read", () => {
		const fake = fakeHerdr();
		fake.setFg("refused");
		const r = runSync(fake, pane());
		expect(r).toMatchObject({ code: EXIT_FAILED, lines: ["FAILED w9:p3 — pane process-info (exit 1): socket_error"] });
		expect(kinds(r.calls)).toEqual(["pane process-info"]);
	});

	it("keep: after a DONE, waits until the foreground leaves the shell again, then for its return: two DONE lines, no IDLE even at the prompt at start", async () => {
		const fake = fakeHerdr();
		fake.setFg("shell");
		const h = start(fake, pane({ keep: true }));
		await fake.untilCalled("pane process-info", 3);
		expect(h.out).toBe("");
		fake.setFg("busy");
		await fake.untilCalled("pane process-info", fake.calls().length + 1);
		fake.setFg("shell");
		await h.waitLine("DONE w9:p3");
		const before = fake.calls().length;
		fake.setFg("busy");
		await fake.untilCalled("pane process-info", before + 1);
		fake.setFg("shell");
		await h.waitLine("DONE w9:p3", 2);
		expect(h.out).not.toContain("IDLE");
		h.stop();
	});
});

describe("pane watch: match / regex", () => {
	it("match: pane wait-output with herdr_run's semantics (source recent, 40 lines, no timeout) → MATCH w9:p3 <line> + the last clean lines, exit 0", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane({ match: { type: "substring", value: "FIN" } }));
		await fake.untilCalled("pane wait-output");
		expect(readFileSync(fake.log, "utf8")).toContain("pane wait-output w9:p3 --match FIN --source recent --lines 40");
		expect(h.out).toBe("");
		fake.matches("FIN: descargado");
		await h.waitLine("MATCH w9:p3 FIN: descargado");
		await h.exit();
		expect(h.out.split("\n").filter((l) => l !== "")).toEqual(["MATCH w9:p3 FIN: descargado", "  100.0M 100[##############] 100%", "fin"]);
		expect(h.child.exitCode).toBe(0);
	});

	it("regex: --regex, the matched line is unescaped (a quote in it) and cut to the notice budget", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane({ match: { type: "regex", value: "^FIN " } }));
		await fake.untilCalled("pane wait-output");
		expect(readFileSync(fake.log, "utf8")).toContain("--regex ^FIN ");
		fake.matches('said \\"hi\\" ' + "x".repeat(600));
		await h.waitLine("MATCH w9:p3 said \"hi\" ");
		await h.exit();
		const line = h.out.split("\n")[0]!;
		expect(line.startsWith('MATCH w9:p3 said "hi" ')).toBe(true);
		expect(line.length).toBeLessThanOrEqual(500);
	});

	it("the pane is closed while waiting for the line → the wait ends by itself with its own error; the target is asked once more → GONE w9:p3, exit 3 (never FAILED)", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane({ match: { type: "substring", value: "FIN" } }));
		await fake.untilCalled("pane wait-output");
		fake.setFg("gone");
		await h.waitLine("GONE w9:p3");
		await h.exit();
		expect(h.out).not.toContain("FAILED");
		expect(h.child.exitCode).toBe(EXIT_GONE);
	});

	it("the pane is closed under a wait-output that never notices it (as the real herdr) → the kill reaches the wait: no fake `pane wait-output` survives GONE", async () => {
		const fake = fakeHerdr();
		const h = start(fake, pane({ match: { type: "substring", value: "FIN" } }), { FAKE_BOUND: "1000000000", FAKE_WO_HOLD: "1" });
		await fake.untilCalled("pane wait-output");
		const pid = fake.waitPids()[0];
		expect(pid).toBeGreaterThan(0);
		expect(alive(pid)).toBe(true);
		fake.setFg("gone");
		await h.waitLine("GONE w9:p3");
		await h.exit();
		expect(h.out).not.toContain("FAILED");
		expect(h.child.exitCode).toBe(EXIT_GONE);
		expect(alive(pid)).toBe(false);
	});

	it("a wait that fails while the pane is still there → FAILED w9:p3 — <step> (exit N): <code>, exit 4", async () => {
		const fake = fakeHerdr();
		// the fake's own bound, short: 3 polls without a match → its timeout envelope, the pane still answering
		const h = start(fake, pane({ match: { type: "substring", value: "FIN" } }), { FAKE_BOUND: "3" });
		await h.waitLine("FAILED w9:p3 — pane wait-output (exit 1): timeout");
		await h.exit();
		expect(h.child.exitCode).toBe(EXIT_FAILED);
	});
});
