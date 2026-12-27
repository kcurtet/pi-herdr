import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rawWindowFor } from "../src/readclean.ts";
import { shellQuote, settleJob } from "../src/jobs/settle.ts";
import { BLOCKED_MARKER, DEFAULT_LINES, EXIT_FAILED, EXIT_GONE, MAX_LINES, MONITOR_MAX_TTL_MS, TAB_CLOSE_FAILED } from "../src/jobs/protocol.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake `herdr` on the PATH (sh): records every call, answers like the real CLI (errors as JSON on stderr, exit 1). */
/** `gone`: the agent answers agent_not_found. `mode`: the prompt's answer (`blocked`, `stalled`, `timeout`, `gone`, `busy`, `done-slow`, `blocked-midturn`). `closeFail`: the next close exits 1. `done-slow` is a handshake, not a sleep: the prompt writes `done` once its answer is out, and `agent get` answers gone only after that file exists (bounded, so a prompt that never ends cannot hang the suite). */
function fakeHerdr(): { bin: string; log: string; gone: string; mode: string; closeFail: string; done: string; setMode(mode: string): void } {
	const dir = mkdtempSync(join(tmpdir(), "jobs-"));
	tmpDirs.push(dir);
	const log = join(dir, "calls.log");
	const gone = join(dir, "gone");
	const mode = join(dir, "mode");
	const closeFail = join(dir, "close-fail");
	const done = join(dir, "done");
	const bin = join(dir, "herdr");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'echo "$1 $2 | $3 | $4 | $5" >> "$FAKE_LOG"',
			'mode=$(cat "$FAKE_MODE" 2>/dev/null)',
			'case "$1 $2" in',
			'  "agent get")',
			'    mode=$(cat "$FAKE_MODE" 2>/dev/null)',
			'    if [ -f "$FAKE_GONE" ]; then',
			'      if [ "$mode" = done-slow ]; then',
			'        i=0; until [ -f "$FAKE_DONE" ] || [ "$i" -ge 500 ]; do sleep 0.01; i=$((i + 1)); done',
			'      fi',
			'      echo \'{"error":{"code":"agent_not_found","message":"gone"}}\' >&2; exit 1',
			'    fi',
			'    echo \'{"result":{"agent":{"agent_status":"working","state_change_seq":10}}}\'; exit 0;;',
			'  "agent prompt")',
			'    case "$mode" in',
			'      blocked) echo \'{"error":{"code":"agent_blocked","message":"already blocked"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      stalled) echo \'{"error":{"code":"agent_prompt_stalled","message":"no working within 5000ms"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      timeout) echo \'{"error":{"code":"timeout","message":"deadline"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      gone) sleep 2; exit 0;;',
			'      done-slow) echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"done","completion_seq":9}}}\'; : >"$FAKE_DONE"; exit 0;;',
			'      blocked-midturn) sleep 0.05; echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"blocked"}}}\'; exit 0;;',
			'      busy) echo \'{"error":{"code":"agent_busy","message":"refused"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'    esac',
			'    echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"done","completion_seq":264,"pane_id":"w9:p3","tab_id":"w9:t2"}}}\'; exit 0;;',
			'  "agent read")',
			'    printf " todo listo\\n\\n 186 passed\\n"',
			`    printf ' ${"x".repeat(700)}\\n'`,
			`    printf ' ${BLOCKED_MARKER} a question\\n'`,
			'    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do printf " line %s\\n" "$i"; done',
			// real replies the filter must keep: a diffstat (one signal, not a statusline) and a path-only answer
			`    printf '%s\\n' '↑2 ↓1 src/a.ts' '~/dev/nyx/src/index.ts' ${JSON.stringify(" " + "ñ".repeat(600))}`,
			// the TUI chrome that sits under the reply in a snapshot (seen live): dropped by the job
			`    printf '%s\\n' 'READY' '${"─".repeat(16)}' '~/dev/x (main)$' '↑11k ↓5 R768 CH6% $0.015 1.0%/1.0M (auto)   (zai) glm-5.4 • high' '5h:19% left (↺in 1h 25m) Web / month:1000/1000'`,
			// the rest of readclean's unconditional drops, mirrored by the job: a wrapped fragment whose 2nd signal ends the line (a trailing \b), a rule run BEFORE the spinner char, the `│` padding line
			`    printf '%s\\n' '5h:19% left glm-5.4 • high' '────────────⠋ Working' '│'`,
			'    exit 0;;',
			'  "tab close" | "pane close")',
			'    if [ -f "$FAKE_CLOSE_FAIL" ]; then rm -f "$FAKE_CLOSE_FAIL"; exit 1; fi',
			'    exit 0;;',
			'esac',
			'echo "unexpected $*" >&2; exit 9',
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	return { bin, log, gone, mode, closeFail, done, setMode: (m) => writeFileSync(mode, m) };
}

interface Run {
	code: number;
	lines: string[];
	calls: string[];
}

function run(fake: ReturnType<typeof fakeHerdr>, job: ReturnType<typeof settleJob>, env: Record<string, string> = {}): Run {
	const r = spawnSync("/bin/sh", ["-c", job.command], {
		encoding: "utf8",
		env: { PATH: `${dirname(fake.bin)}:${process.env.PATH ?? ""}`, FAKE_LOG: fake.log, FAKE_GONE: fake.gone, FAKE_MODE: fake.mode, FAKE_CLOSE_FAIL: fake.closeFail, FAKE_DONE: fake.done, HOME: process.env.HOME, ...env },
	});
	const calls = existsSync(fake.log) ? readFileSync(fake.log, "utf8").trim().split("\n").filter(Boolean) : [];
	return { code: r.status ?? -1, lines: r.stdout.split("\n").filter((l) => l !== ""), calls };
}

describe("settle job: the shell text survives quoting", () => {
	it("shellQuote keeps quotes, $, backticks, newlines and unicode intact through sh", () => {
		const text = 'di "hola" `whoami` $HOME \\n \n línea 2; rm -rf / && it\'s ☃';
		const r = spawnSync("sh", ["-c", `printf '%s' ${shellQuote(text)}`], { encoding: "utf8" });
		expect(r.stdout).toBe(text);
	});
});

describe("settle job: one submission, a settle, the agent's lines, the tab closed", () => {
	it("prints SETTLED <status> <name> <pane> <tab> <seq>, the latest ≤lines clean agent lines (chrome, blocked marker, blanks dropped; 500 chars each), CLOSED <tab>", () => {
		const fake = fakeHerdr();
		const job = settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "say READY-1", topology: "tab", lines: 10, pollMs: 20 });
		expect(job.description).toBe("herdr_delegate t-1 (/tmp)");
		expect(job.monitorArgs).toEqual({ description: "herdr_delegate t-1 (/tmp)", command: job.command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true });
		const r = run(fake, job);
		expect(r.code).toBe(0);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 264");
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		const agentLines = r.lines.slice(1, -1);
		expect(agentLines).toHaveLength(10);
		// the LATEST 10 clean lines: the reply at the end, the TUI chrome under it dropped (seen live: separators, prompt, statusline, time line)
		// the latest 10 clean lines: the reply at the end, the TUI chrome under it dropped; the diffstat, the path and the multibyte line are replies, kept
		expect(agentLines.slice(0, 6)).toEqual([" line 10", " line 11", " line 12", " line 13", " line 14", " line 15"]);
		expect(agentLines.slice(6)).toEqual(["↑2 ↓1 src/a.ts", "~/dev/nyx/src/index.ts", ` ${"ñ".repeat(499)}`, "READY"]);
		// 500 CHARACTERS, not bytes: the multibyte line keeps whole ñ's
		expect(Buffer.byteLength(agentLines[8]!)).toBe(1 + 499 * 2);
		expect(r.lines.join("\n")).not.toMatch(/↑11k|left \(|\(main\)\$|──/);
		expect(r.calls.find((c) => c.startsWith("agent read"))).toBe("agent read | t-1 | --source | recent-unwrapped");
		expect(settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", lines: 10 }).command).toContain(`--lines ${rawWindowFor(10)} 2>/dev/null`);
		expect(agentLines.join("\n")).not.toContain(BLOCKED_MARKER);
		expect(agentLines.every((l) => l.length <= 500)).toBe(true);
		expect(r.calls.map((c) => c.split(" |")[0]).slice(0, 2).sort()).toEqual(["agent get", "agent prompt"]);
		expect(r.calls.slice(2).map((c) => c.split(" |")[0])).toEqual(["agent read", "tab close"]);
		expect(r.calls.find((c) => c.startsWith("agent prompt"))).toBe("agent prompt | t-1 | say READY-1 | --wait");
	});

	it("the notice budget holds at the maximum: 12 agent lines → 14 lines, none over 500 chars", () => {
		const fake = fakeHerdr();
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", lines: MAX_LINES, pollMs: 20 }));
		expect(r.lines).toHaveLength(1 + MAX_LINES + 1);
		expect(r.lines.every((l) => l.length <= 500)).toBe(true);
	});

	it("lines default to 10", () => {
		const job = settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab" });
		expect(job.command).toContain(`--lines ${rawWindowFor(DEFAULT_LINES)} `);
	});
});

describe("settle job: the prompt's own refusals end the job with the tab kept", () => {
	it("agent_blocked → BLOCKED, exit 0, nothing read, nothing closed", () => {
		const fake = fakeHerdr();
		fake.setMode("blocked");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: 0, lines: ["BLOCKED t-1 w9:p3 w9:t2"] });
		expect(r.calls.map((c) => c.split(" |")[0]).sort()).toEqual(["agent get", "agent prompt"]);
	});

	it("agent_prompt_stalled → STALLED, exit 0, tab kept", () => {
		const fake = fakeHerdr();
		fake.setMode("stalled");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: 0, lines: ["STALLED t-1 w9:p3 w9:t2"] });
	});

	it("timeout → TIMEOUT, exit 4", () => {
		const fake = fakeHerdr();
		fake.setMode("timeout");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: EXIT_FAILED, lines: ["TIMEOUT t-1 w9:p3 w9:t2"] });
	});

	it("any other refusal → REJECTED with herdr's code, exit 4", () => {
		const fake = fakeHerdr();
		fake.setMode("busy");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: EXIT_FAILED, lines: ["REJECTED t-1 w9:p3 w9:t2 — agent_busy"] });
	});

	it("the child goes blocked mid-turn (a tool approval): BLOCKED in today's shape, exit 0, nothing read, the tab KEPT — the human decides", () => {
		const fake = fakeHerdr();
		fake.setMode("blocked-midturn");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: 0, lines: ["BLOCKED t-1 w9:p3 w9:t2"] });
		// the prompt's wait ran while the child was working (the watchdog polled), then nothing was read, nothing closed
		expect(r.calls.some((c) => c.startsWith("agent read"))).toBe(false);
		expect(r.calls.some((c) => /close/.test(c))).toBe(false);
	});
});

describe("settle job: watchdog", () => {
	it("the agent disappears while the prompt runs → prompt killed, GONE <name> <pane> <tab>, exit 3", () => {
		const fake = fakeHerdr();
		fake.setMode("gone");
		writeFileSync(fake.gone, "");
		const started = Date.now();
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r).toMatchObject({ code: EXIT_GONE, lines: ["GONE t-1 w9:p3 w9:t2"] });
		expect(Date.now() - started).toBeLessThan(1500); // the prompt (2 s) was killed, not waited out
	});

	it("a missing herdr binary → the job fails loudly, exit 4", () => {
		const fake = fakeHerdr();
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }), { PATH: "/nonexistent" });
		expect(r.code).toBe(EXIT_FAILED);
		expect(r.lines[0]).toMatch(/^REJECTED t-1 w9:p3 w9:t2 — /);
	});
});

describe("settle job: the end step closes what the launch created", () => {
	const job = (topology: "tab" | "workspace" | "pane") => settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology, pollMs: 20 });

	it("topology pane → pane close <child pane>, CLOSED <pane>; never the orchestrator's own tab", () => {
		const fake = fakeHerdr();
		const r = run(fake, job("pane"));
		expect(r.code).toBe(0);
		expect(r.lines.at(-1)).toBe("CLOSED w9:p3");
		expect(r.calls.some((c) => c.startsWith("tab close"))).toBe(false);
		expect(r.calls.find((c) => c.startsWith("pane close"))).toMatch(/^pane close \| w9:p3 /);
	});

	it.each(["tab", "workspace"] as const)("topology %s → tab close <tab>, CLOSED <tab> as before", (topology) => {
		const fake = fakeHerdr();
		const r = run(fake, job(topology));
		expect(r.lines.at(-1)).toBe("CLOSED w9:t2");
		expect(r.calls.find((c) => c.startsWith("tab close"))).toMatch(/^tab close \| w9:t2 /);
		expect(r.calls.some((c) => c.startsWith("pane close"))).toBe(false);
	});

	it("herdr refuses the close → TAB-CLOSE-FAILED <id> — …, exit 1", () => {
		const fake = fakeHerdr();
		writeFileSync(fake.closeFail, "");
		const r = run(fake, job("tab"));
		expect(r.code).toBe(1);
		expect(r.lines.at(-1)).toBe(`${TAB_CLOSE_FAILED} w9:t2 — herdr rechazó el close: ciérralo con herdr_close`);
	});
});

describe("settle job: watchdog and the window", () => {
	it("the agent is gone but the prompt had already ended on its own → not GONE: the settle stands", () => {
		const fake = fakeHerdr();
		fake.setMode("done-slow");
		writeFileSync(fake.gone, "");
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", pollMs: 20 }));
		expect(r.code).toBe(0);
		expect(r.lines[0]).toBe("SETTLED done t-1 w9:p3 w9:t2 9");
	});

	it("lines: 0 is clamped to 1 (the window and tail -n follow)", () => {
		const job = settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", lines: 0 });
		expect(job.command).toContain(`--lines ${rawWindowFor(1)} 2>/dev/null`);
		expect(job.command).toContain("tail -n 1");
	});

	it("a task that starts with - reaches herdr as the text, quoted, not as a flag", () => {
		const fake = fakeHerdr();
		const r = run(fake, settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "- uno", topology: "tab", pollMs: 20 }));
		expect(r.code).toBe(0);
		expect(r.calls.find((c) => c.startsWith("agent prompt"))).toBe("agent prompt | t-1 | - uno | --wait");
	});
});

describe("herdr is on the PATH of the job", () => {
	it("resolves HERDR_BIN_PATH when set, like the extension's own client", () => {
		const job = settleJob({ name: "t-1", paneId: "w9:p3", tabId: "w9:t2", cwd: "/tmp", task: "x", topology: "tab", herdrBin: "/opt/herdr/bin/herdr" });
		expect(job.command).toContain("( /opt/herdr/bin/herdr agent prompt");
		expect(job.command).not.toContain("\nherdr agent");
	});
});
