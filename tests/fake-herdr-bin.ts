import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCKED_MARKER } from "../src/jobs/protocol.ts";

/**
 * A fake `herdr` BINARY for the settle job's shell (the socket fake, `fake-herdr.ts`, serves the extension's
 * own client; this one serves the script the job runs): sh, records every call on `log`, answers like the real CLI
 * (JSON; refusals on stderr, exit 1). Driven by files so a test can change an answer while the job runs:
 *   `mode`         the prompt's answer: blocked | stalled | timeout | gone | busy | done-slow | blocked-midturn | blocked-hang | hang
 *   `gone`         exists → `agent get` answers agent_not_found (in `done-slow`: only once `done` exists — a handshake)
 *   `noWaits`      exists → `agent get` answers gone once a wait HANGS with `waits` exhausted (the keep rounds, after the scripted ones)
 *   `waits`        one JSON answer per line: each `agent wait` consumes the next; `hang`, or none left → it never matches
 *   `closeFail`    exists → the next close is refused like herdr refuses (an envelope on stderr, exit 1: `tab_not_found` / `pane_not_found`)
 *   `wtRemoveFail` exists → the next `worktree remove` is refused like herdr refuses a dirty checkout (the envelope on stderr, exit 1; #64)
 *   `wtReal`       exists (two lines: the repo root, the checkout's path) → `worktree remove` really runs git's removal of that checkout, like
 *                 herdr's (the #64 branch-deletion tests, with real git)
 *   `tabCreateFail` exists → the next `tab create` exits 1 (#64)
 *   `gets`         `agent get` answers for the #63 mailbox jobs, by phase (the watchdog probes too, so not per call): line 1 before any
 *                 `agent wait`, line 2 once one was called; absent → working
 *   `keysFail`     exists → the next `pane send-keys` (of the key inside it, or of any key when empty) exits 1 with an envelope (#63)
 *   `textFail`     exists → the next `pane send-text` exits 1 with an envelope (#63)
 *   `waitFail`     exists → the next `agent wait` exits 1 with an envelope (#63)
 *   `getFail`      exists → the next `agent get` (the watchdog's probes included) exits 1 with an envelope that is not agent_not_found (#63)
 *   `notReady`     a number → `agent prompt` answers `agent_not_ready` (a receiver still launching) that many times; mode `launching`: always (#63)
 *   `child`        written by `hang` and `blocked-hang`: the pid of the `sleep` that stands in for a waiting herdr (must die with the job)
 *   `blocked`      written by `blocked-hang` (a child that waits for a human, like a tool approval): once it exists the fake `date` jumps 1000 s
 * The directory also holds a fake `date`: `now` is the time, and once `agent wait` has been called `clockPast`
 * times it jumps 1000 s ahead — the job's clock fires "later" without a test sleeping.
 * `fakeHerdrBin({ spaced: true })` puts the binaries under `dir/with space/`: the job must quote the path of `herdr` everywhere it runs it.
 * `done-slow` is a handshake, not a sleep: the prompt writes `done` once its answer is out, and `agent get` answers gone
 * only after that file exists (bounded, so a prompt that never ends cannot hang the suite).
 */
export interface FakeHerdrBin {
	bin: string;
	dir: string;
	log: string;
	mode: string;
	gone: string;
	noWaits: string;
	blocked: string;
	waits: string;
	gets: string;
	keysFail: string;
	textFail: string;
	waitFail: string;
	getFail: string;
	notReady: string;
	closeFail: string;
	wtRemoveFail: string;
	wtReal: string;
	tabCreateFail: string;
	done: string;
	child: string;
	hanging: string;
	now: string;
	clockPast: string;
	waitsSeen: string;
	/** What the job's environment needs: the PATH with the binary first, and the `FAKE_*` files. */
	env(extra?: Record<string, string>): Record<string, string>;
	setMode(mode: string): void;
	/** The next call of that step exits 1 with an envelope; `pane send-keys` only when it carries `key` (any key when omitted) (#63). */
	failOnce(step: "pane.sendText" | "pane.sendKeys" | "agent.wait" | "agent.get", key?: string): void;
	/** `agent prompt` answers `agent_not_ready` its next `times` calls (#63). */
	notReadyTimes(times: number): void;
}

const GONE = `echo '{"error":{"code":"agent_not_found","message":"gone"}}' >&2; exit 1`;
const AGENT_READ = [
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
];

export function fakeHerdrBin(opts: { spaced?: boolean } = {}): FakeHerdrBin {
	const dir = mkdtempSync(join(tmpdir(), "jobs-"));
	const file = (n: string) => join(dir, n);
	// The binaries (`herdr`, `date`) live in `binDir`: under a directory with a space when `spaced`, like a HERDR_BIN_PATH that has one.
	const binDir = opts.spaced ? join(dir, "with space") : dir;
	if (binDir !== dir) mkdirSync(binDir);
	const paths = { log: file("calls.log"), blocked: file("blocked"), mode: file("mode"), gone: file("gone"), noWaits: file("no-waits"), waits: file("waits"), gets: file("gets"), keysFail: file("keys-fail"), textFail: file("text-fail"), waitFail: file("wait-fail"), getFail: file("get-fail"), notReady: file("not-ready"), closeFail: file("close-fail"), wtRemoveFail: file("wt-remove-fail"), wtReal: file("wt-real"), tabCreateFail: file("tab-create-fail"), done: file("done"), child: file("child"), hanging: file("hanging"), now: file("now"), clockPast: file("clock-past"), waitsSeen: file("waits-seen") };
	writeFileSync(paths.now, String(1_800_000_000));
	const bin = join(binDir, "herdr");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'echo "$1 $2 | $3 | $4 | $5" >> "$FAKE_LOG"',
			'mode=$(cat "$FAKE_MODE" 2>/dev/null)',
			'case "$1 $2" in',
			'  "agent get")',
			'    if [ -f "$FAKE_GET_FAIL" ]; then rm -f "$FAKE_GET_FAIL"; echo \'{"error":{"code":"socket_error","message":"boom"},"id":"cli:agent:get"}\' >&2; exit 1; fi',
			'    n=$(cat "$FAKE_WAITS_SEEN" 2>/dev/null || echo 0)',
			'    if [ "$n" -ge 1 ]; then gets=$(sed -n 2p "$FAKE_GETS" 2>/dev/null); else gets=$(sed -n 1p "$FAKE_GETS" 2>/dev/null); fi',
			'    if [ -n "$gets" ]; then echo "$gets"; exit 0; fi',
			'    if [ -f "$FAKE_GONE" ] || { [ -f "$FAKE_NO_WAITS" ] && [ -f "$FAKE_HANGING" ]; }; then',
			'      if [ "$mode" = done-slow ]; then',
			'        i=0; until [ -f "$FAKE_DONE" ] || [ "$i" -ge 500 ]; do sleep 0.01; i=$((i + 1)); done',
			'      fi',
			`      ${GONE};`,
			'    fi;',
			'    echo \'{"result":{"agent":{"agent_status":"working","state_change_seq":10}}}\'; exit 0;;',
			'  "agent prompt")',
			'    if [ -f "$FAKE_NOT_READY" ] && [ "$(cat "$FAKE_NOT_READY" 2>/dev/null)" -gt 0 ]; then echo "$(( $(cat "$FAKE_NOT_READY") - 1 ))">"$FAKE_NOT_READY"; echo \'{"error":{"code":"agent_not_ready","message":"launching"},"id":"cli:agent:prompt"}\' >&2; exit 1; fi',
			'    case "$mode" in',
			'      launching) echo \'{"error":{"code":"agent_not_ready","message":"launching"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      blocked) echo \'{"error":{"code":"agent_blocked","message":"already blocked"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      stalled) echo \'{"error":{"code":"agent_prompt_stalled","message":"no working within 5000ms"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'      timeout) echo \'{"error":{"code":"timeout","message":"deadline"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			// exec: the pid the job knows IS the sleep, so a kill of the child is observable (no orphaned `sleep` behind a dead sh)
			// gone answers agent_not_found with no handshake: the watchdog may kill the prompt before it could write its pid, so it writes none
			'      gone) exec sleep 2;;',
			'      hang) echo $$ >"$FAKE_CHILD"; exec sleep 30;;',
			// a child blocked on a human (a tool approval): it hangs, and the clock jumps once it is there
			'      blocked-hang) echo $$ >"$FAKE_CHILD"; : >"$FAKE_BLOCKED"; exec sleep 30;;',
			'      done-slow) echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"done","completion_seq":9}}}\'; : >"$FAKE_DONE"; exit 0;;',
			'      blocked-midturn) sleep 0.05; echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"blocked"}}}\'; exit 0;;',
			'      busy) echo \'{"error":{"code":"agent_busy","message":"refused"},"id":"cli:agent:prompt"}\' >&2; exit 1;;',
			'    esac',
			'    echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"done","completion_seq":264,"pane_id":"w9:p3","tab_id":"w9:t2"}}}\'; exit 0;;',
			'  "agent wait")',
			'    if [ -f "$FAKE_WAIT_FAIL" ]; then rm -f "$FAKE_WAIT_FAIL"; echo \'{"error":{"code":"timeout","message":"deadline"},"id":"cli:agent:wait"}\' >&2; exit 1; fi',
			'    seen=$(cat "$FAKE_WAITS_SEEN" 2>/dev/null); echo "$(( ${seen:-0} + 1 ))">"$FAKE_WAITS_SEEN"',
			'    ans=$(head -n 1 "$FAKE_WAITS" 2>/dev/null)',
			'    if [ -z "$ans" ] || [ "$ans" = hang ]; then echo $$ >"$FAKE_CHILD"; : >"$FAKE_HANGING"; exec sleep 30; fi',
			'    tail -n +2 "$FAKE_WAITS" >"$FAKE_WAITS.tmp" 2>/dev/null; mv "$FAKE_WAITS.tmp" "$FAKE_WAITS"',
			'    echo "$ans"; exit 0;;',
			...AGENT_READ,
			'  "pane send-text")',
			'    if [ -f "$FAKE_TEXT_FAIL" ]; then rm -f "$FAKE_TEXT_FAIL"; echo \'{"error":{"code":"pane_not_found","message":"no pane"},"id":"cli:pane:send-text"}\' >&2; exit 1; fi',
			'    exit 0;;',
			'  "pane send-keys")',
			'    if [ -f "$FAKE_KEYS_FAIL" ] && { [ ! -s "$FAKE_KEYS_FAIL" ] || [ "$(cat "$FAKE_KEYS_FAIL")" = "$4" ]; }; then rm -f "$FAKE_KEYS_FAIL"; echo \'{"error":{"code":"pane_not_found","message":"no pane"},"id":"cli:pane:send-keys"}\' >&2; exit 1; fi',
			'    exit 0;;',
			'  "tab close" | "pane close")',
			'    if [ -f "$FAKE_CLOSE_FAIL" ]; then rm -f "$FAKE_CLOSE_FAIL"; echo \'{"error":{"code":"\'${1}\'_not_found","message":"no such \'${1}\'"},"id":"cli:\'${1}\':close"}\' >&2; exit 1; fi',
			'    exit 0;;',
			// #64: the worktree's removal at the end step — herdr's refusal for a dirty checkout, exactly on stderr with exit 1; or, told the repo and
			// the checkout, git's real removal (the branch-deletion tests: `branch -d` refuses a branch still checked out there)
			'  "worktree remove")',
			'    if [ -f "$FAKE_WT_REMOVE_FAIL" ]; then rm -f "$FAKE_WT_REMOVE_FAIL"; echo \'{"error":{"code":"dirty_worktree_requires_force","message":"the checkout has uncommitted changes"},"id":"cli:worktree:remove"}\' >&2; exit 1; fi',
			'    if [ -f "$FAKE_WT_REAL" ]; then git -C "$(sed -n 1p "$FAKE_WT_REAL")" worktree remove "$(sed -n 2p "$FAKE_WT_REAL")" >/dev/null 2>&1; exit $?; fi',
			'    exit 0;;',
			'  "tab create")',
			'    if [ -f "$FAKE_TAB_CREATE_FAIL" ]; then rm -f "$FAKE_TAB_CREATE_FAIL"; exit 1; fi',
			'    exit 0;;',
			'esac',
			'echo "unexpected $*" >&2; exit 9',
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	const date = join(binDir, "date");
	writeFileSync(date, ['#!/bin/sh', 'now=$(cat "$FAKE_NOW")', 'if [ -f "$FAKE_BLOCKED" ] || { [ -f "$FAKE_CLOCK_PAST" ] && [ "$(cat "$FAKE_WAITS_SEEN" 2>/dev/null || echo 0)" -ge "$(cat "$FAKE_CLOCK_PAST")" ]; }; then now=$((now + 1000)); fi', 'echo "$now"', ''].join("\n"));
	chmodSync(date, 0o755);
	const fake: FakeHerdrBin = {
		bin,
		dir,
		...paths,
		env: (extra) => ({ PATH: `${binDir}:${process.env.PATH ?? ""}`, FAKE_LOG: paths.log, FAKE_MODE: paths.mode, FAKE_BLOCKED: paths.blocked, FAKE_GONE: paths.gone, FAKE_NO_WAITS: paths.noWaits, FAKE_WAITS: paths.waits, FAKE_GETS: paths.gets, FAKE_KEYS_FAIL: paths.keysFail, FAKE_TEXT_FAIL: paths.textFail, FAKE_WAIT_FAIL: paths.waitFail, FAKE_GET_FAIL: paths.getFail, FAKE_NOT_READY: paths.notReady, FAKE_CLOSE_FAIL: paths.closeFail, FAKE_WT_REMOVE_FAIL: paths.wtRemoveFail, FAKE_WT_REAL: paths.wtReal, FAKE_TAB_CREATE_FAIL: paths.tabCreateFail, FAKE_DONE: paths.done, FAKE_CHILD: paths.child, FAKE_HANGING: paths.hanging, FAKE_NOW: paths.now, FAKE_CLOCK_PAST: paths.clockPast, FAKE_WAITS_SEEN: paths.waitsSeen, HOME: process.env.HOME ?? "", ...extra }),
		setMode: (mode) => writeFileSync(paths.mode, mode),
		failOnce: (step, key) => writeFileSync({ "pane.sendText": paths.textFail, "pane.sendKeys": paths.keysFail, "agent.wait": paths.waitFail, "agent.get": paths.getFail }[step], key ?? ""),
		notReadyTimes: (times) => writeFileSync(paths.notReady, String(times)),
	};
	return fake;
}

/** The recorded calls, one per line (`agent get | t-1 | | |`). Empty before the first call. */
export function callsOf(fake: FakeHerdrBin): string[] {
	return existsSync(fake.log) ? readFileSync(fake.log, "utf8").trim().split("\n").filter(Boolean) : [];
}

/** Removes the fake's directory (the test's `afterEach`). */
export function removeFake(fake: FakeHerdrBin): void {
	rmSync(fake.dir, { recursive: true, force: true });
}
