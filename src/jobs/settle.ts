/**
 * The settle job (spec #54 D3/D4; #60): a shell script pi-monitor runs for one child. It is the
 * single submission — `herdr agent prompt … --wait` — and nothing else ever prompts the child, so
 * the turn that settles is the one the job started (D3). What it prints is the protocol
 * (protocol.ts), one line per fact, under pi-monitor's notice budget; everything else goes to the
 * job's logs. Pure: this module builds strings and never talks to herdr or pi.
 *
 *   submit → wait (idle|done) → SETTLED + the agent's last clean lines → what was launched closed → CLOSED
 *   refused (agent_blocked / agent_prompt_stalled) or blocked mid-turn → BLOCKED / STALLED, the tab is kept (a human decides)
 *   the agent vanishes while the prompt runs → the watchdog kills the prompt → GONE
 */

import { rawWindowFor, SIGNALS } from "../readclean.ts";
import { BLOCKED, BLOCKED_MARKER, CLOSED, DEFAULT_LINES, MAX_LINES, MONITOR_MAX_TTL_MS, NOTICE_LINE_CHARS, STATE_BLOCKED, STATE_DONE, STATE_IDLE, TAB_CLOSE_FAILED } from "./protocol.ts";
import type { Topology } from "../herdr-types.ts";

export interface SettleJobInput {
	name: string;
	paneId: string;
	tabId: string;
	cwd: string;
	/** The task text, trailer included: it travels inside the command, quoted. */
	task: string;
	/** What the launch created: a `pane` launch is a split of the orchestrator's own tab, so the end step closes only the pane. */
	topology: Topology;
	/** Agent lines the notice carries after a settle (default 10, max 12 — R-60d). */
	lines?: number;
	/** The `herdr` binary: `HERDR_BIN_PATH` when the extension's own client honours it; bare `herdr` otherwise. */
	herdrBin?: string;
	/** Watchdog poll while the prompt runs (spec: 2 s; tests shorten it). */
	pollMs?: number;
}

export interface SettleJob {
	description: string;
	command: string;
	/** What `ctx.executeTool("monitor", …)` takes. */
	monitorArgs: { description: string; command: string; persistent: true; ttl_ms: number; untilExit: true };
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quotes one shell word for POSIX sh / bash: bare when it is a plain word, single-quoted otherwise
 * (a single quote inside becomes `'\''`). Newlines, `$`, backticks and backslashes stay literal.
 */
export function shellQuote(word: string): string {
	if (SAFE_WORD.test(word)) return word;
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The task as one line for `printf '%b'`: every backslash doubled, newlines as `\\n` — the command never carries a raw newline.
 * Exported for the size guard of `herdr_delegate` (#60): what travels is this form, not the raw text.
 */
export function printfArg(text: string): string {
	return shellQuote(text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n"));
}

/** A JS regex source as an ERE for awk: `(?:`, `\\d`, `\\s` and `\\/` spelled POSIX; backslashes doubled for awk's string literal. `\\b` is `(^|[^A-Za-z0-9_]|$)`: one form for both ends of a line — a trailing one must also match at the end (a wrapped statusline fragment ending in `• high` is a statusline in readclean, and so here). */
function ere(re: RegExp): string {
	return re.source.replaceAll("(?:", "(").replace(/\[\\d([^\]]*)\]/g, "[0-9$1]").replaceAll("\\d", "[0-9]").replaceAll("\\s", "[[:space:]]").replaceAll("\\b", "(^|[^A-Za-z0-9_]|$)").replaceAll("\\/", "/").replaceAll("\\", "\\\\");
}
/** readclean's status mark, in awk: a line with fewer than 2 of the signals is printed (it is not a statusline). */
const STATUS_MARK_AWK = `{ s = 0; ${SIGNALS.map((re) => `if ($0 ~ "${ere(re)}") s++`).join("; ")}; if (s < 2) print }`;

/**
 * The lines the job prints for the agent: chrome, the marker (R-60d) and blank lines dropped, then the
 * LATEST `lines` (the reply is at the end), `NOTICE_LINE_CHARS` characters each. The chrome is exactly what
 * `src/readclean.ts` drops unconditionally: a rule, a TUI label, a spinner (a rule run on either side of the
 * spinner char), a statusline (≥2 of its signals in one line — a diffstat `↑2 ↓1` has one and is a reply), the
 * input prompt (ending in `$` — a path-only answer is a reply) and the blank padding (spaces and the `│` border).
 * The raw window is `rawWindowFor`: the snapshot's tail is chrome and the reply sits above
 * it (seen live: a 10-line window held only chrome). Spec D4 says `--lines <lines>`; the orchestrator amends
 * the spec, not this file.
 */
const SPINNER_CHARS = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const RULE_RUN = "[─━═]{4,}";
const AGENT_LINES_FILTER = [
	`grep -v '${BLOCKED_MARKER}'`,
	`grep -vE '^[[:space:]]*[─━═]+[[:space:]]*│?[[:space:]]*$'`,
	`grep -vE '^[[:space:]]*(Thinking blocks: (hidden|shown)|Thinking(\\.\\.\\.|…))[[:space:]]*$'`,
	`grep -vE '${SPINNER_CHARS}.*${RULE_RUN}|${RULE_RUN}.*${SPINNER_CHARS}'`,
	// The awk needs GNU Awk: interval expressions (`{4,}` in the signals) and multibyte brackets.
	`awk '${STATUS_MARK_AWK}'`,
	`grep -vE '^[[:space:]]*[~/][^ ]*( \\([^)]*\\))?\\$[[:space:]]*$'`,
	`grep -vE '^[[:space:]]*│?[[:space:]]*$'`,
	`tail -n LINES`,
	// `cut -c` counts characters only under a UTF-8 locale (bytes under C): a multibyte reply is never cut mid-character.
	`LC_ALL=C.UTF-8 cut -c1-${NOTICE_LINE_CHARS}`,
].join(" | ");

export function settleJob(input: SettleJobInput): SettleJob {
	const lines = Math.max(1, Math.min(MAX_LINES, input.lines ?? DEFAULT_LINES));
	const herdr = shellQuote(input.herdrBin?.trim() || "herdr");
	const name = shellQuote(input.name);
	const pane = shellQuote(input.paneId);
	const tab = shellQuote(input.tabId);
	const where = `${name} ${pane} ${tab}`;
	const sleep = Math.max(0.01, (input.pollMs ?? 2_000) / 1_000);
	const description = `herdr_delegate ${input.name} (${input.cwd})`;
	const command = [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/herdr-delegate.$$.log`,
		// The trap covers every exit this shell sees. A SIGKILL of the job (pi-monitor's ttl, a kill -9) cannot run it: that file stays for the OS's tmp cleaner.
		`trap 'rm -f "$out"' EXIT`,
		// The one submission (D3): the prompt's wait returns when the child settles. The subshell leaves the prompt's exit code in the file.
		`text=$(printf '%b' ${printfArg(input.task)})`,
		`( ${herdr} agent prompt ${name} "$text" --wait --until ${STATE_IDLE} --until ${STATE_DONE} --until ${STATE_BLOCKED}; echo "exit:$?" >>"$out" ) >"$out" 2>&1 &`,
		"pid=$!",
		// Watchdog: while the prompt runs, herdr must still know the agent (only its own agent_not_found counts: a herdr that cannot be run is not a gone agent).
		// A prompt that ended by itself (its exit is in the file) is not a gone agent either.
		"while kill -0 \"$pid\" 2>/dev/null; do",
		`  if ${herdr} agent get ${name} 2>&1 >/dev/null | grep -q '"code":"agent_not_found"'; then`,
		'    if grep -q \'^exit:\' "$out" 2>/dev/null; then break; fi',
		'    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null',
		`    echo 'GONE ${where}'; exit 3`,
		"  fi",
		`  sleep ${sleep}`,
		"done",
		'wait "$pid" 2>/dev/null',
		`code=$(sed -n 's/^exit://p' "$out" | tail -n 1); code=\${code:-1}`,
		'if [ "$code" -ne 0 ]; then',
		// herdr prints its refusals as a JSON envelope on stderr (exit 1): the code is in the text.
		`  if grep -q '"code":"agent_blocked"' "$out"; then echo 'BLOCKED ${where}'; exit 0; fi`,
		`  if grep -q '"code":"agent_prompt_stalled"' "$out"; then echo 'STALLED ${where}'; exit 0; fi`,
		`  if grep -q '"code":"timeout"' "$out"; then echo 'TIMEOUT ${where}'; exit 4; fi`,
		`  if grep -q '"code":"agent_not_found"' "$out"; then echo 'GONE ${where}'; exit 3; fi`,
		`  err=$(grep -o '"code":"[^"]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`  echo "REJECTED ${where} — \${err:-herdr exit $code}"; exit 4`,
		"fi",
		`status=$(grep -o '"agent_status":"[a-z]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`seq=$(grep -o '"completion_seq":[0-9]*' "$out" | head -n 1 | cut -d: -f2)`,
		`[ -n "$seq" ] || seq=$(grep -o '"state_change_seq":[0-9]*' "$out" | head -n 1 | cut -d: -f2)`,
		// Blocked mid-turn (a tool approval): the turn is intact and waits for a human — the tab stays, like after agent_blocked.
		`if [ "$status" = '${STATE_BLOCKED}' ]; then echo '${BLOCKED} ${where}'; exit 0; fi`,
		`echo "SETTLED \${status:-unknown} ${where} \${seq:--}"`,
		`${herdr} agent read ${name} --source recent-unwrapped --lines ${rawWindowFor(lines)} 2>/dev/null | ${AGENT_LINES_FILTER.replaceAll("LINES", String(lines))}`,
		// C1: a pane launch is a split of the ORCHESTRATOR's tab — `tab close` there would close this session's own tab. Only the child's pane goes.
		`if ${herdr} ${input.topology === "pane" ? `pane close ${pane}` : `tab close ${tab}`} >/dev/null 2>&1; then echo '${CLOSED} ${input.topology === "pane" ? pane : tab}'; else echo '${TAB_CLOSE_FAILED} ${input.topology === "pane" ? pane : tab} — herdr rechazó el close: ciérralo con herdr_close'; exit 1; fi`,
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true } };
}
