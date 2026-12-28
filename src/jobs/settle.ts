/**
 * The settle job (spec #54 D3/D4; #60, #61): a shell script pi-monitor runs for one child. It is the
 * single submission — `herdr agent prompt … --wait` — and nothing else ever prompts the child, so
 * the turn that settles is the one the job started (D3). What it prints is the protocol
 * (protocol.ts), one line per fact: a protocol line goes out as an event of its own — the job pauses past pi-monitor's 2 s flush before
 * printing what follows it (PROTOCOL_PAUSE_MS) — and pi-monitor's final notice carries the last 15 lines it saw; everything else is in the
 * job's logs and in an earlier event. Pure: this module builds strings and never talks to herdr or pi.
 *
 *   submit → wait (idle|done) → SETTLED + the agent's last clean lines → what was launched closed → CLOSED
 *   refused (agent_blocked / agent_prompt_stalled) or blocked mid-turn → BLOCKED / STALLED, the tab is kept (a human decides)
 *   the agent vanishes while a child of the job waits → the watchdog kills it → GONE
 *   the job's clock (timeoutMinutes), or the prompt's own timeout, runs out → the child killed, the lines, what was launched closed → TIMEOUT
 *   keep → SETTLED + the lines + KEPT, then every later turn the same (what was launched stays: herdr_close ends it)
 *   a worktree launch (#64, D7) → before the close: clean and merged into its base → WORKTREE_REMOVED (herdr removed it with its workspace; then
 *     its branch with `branch -d`, never `-D`: a leftover branch is a collision for the next launch of the same name),
 *     else WORKTREE_KEPT <path> <reason> (dirty, unmerged, git: …, herdr: <code>) and the checkout stays, its workspace kept open for a human
 *   refused on a worktree child (REJECTED) → the same end step (cleanup rule, close): the prompt was never typed, nothing of value exists; exit 4 —
 *     except `agent_busy`: the agent is alive and working (someone typed in its pane before the job's prompt), so the tab is kept, like BLOCKED
 *
 * Every herdr child of the job is spawned directly, so `pid` IS the herdr process: a kill of it reaches herdr
 * (a subshell around it would orphan it), and pi-monitor's kill of the process group reaches it too.
 */

import { rawWindowFor, SIGNALS } from "../readclean.ts";
import { isConventionWorktreePath } from "../intents/worktree.ts";
import { BLOCKED, BLOCKED_MARKER, CLOSED, DEFAULT_LINES, GONE, KEPT, MAX_LINES, MONITOR_MAX_TTL_MS, NOTICE_LINE_CHARS, PROTOCOL_PAUSE_MS, REJECTED, SETTLED, STALLED, STATE_BLOCKED, STATE_DONE, STATE_IDLE, STATE_WORKING, TAB_CLOSE_FAILED, TIMEOUT, WORKTREE_KEPT, WORKTREE_REMOVED } from "./protocol.ts";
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
	/** Watchdog poll while a child of the job waits (spec: 2 s; tests shorten it). */
	pollMs?: number;
	/** #86: the pause after a protocol line that more lines follow, past pi-monitor's 2 s flush (PROTOCOL_PAUSE_MS; tests shorten it). */
	pauseMs?: number;
	/** #61: the job's own clock (`timeoutMinutes`). Absent → no clock: the job waits as long as pi-monitor's ttl allows. */
	timeoutMs?: number;
	/** #61: report every settle and keep what was launched for the next turn; `herdr_close` ends it. */
	keep?: boolean;
	/**
	 * #64 (D7): the child works in a worktree the launch created — its herdr workspace, the branch the checkout was
	 * born from, the repo that branch lives in and the branch itself (the worktree's name: `branch -d` after the removal,
	 * the launch's undo's rule). The cleanup step exists only when `cwd` is a launch's checkout by the path convention
	 * (`isConventionWorktreePath`): ours is recognised by the path, never by a record, and another cwd gets no step.
	 */
	worktree?: { workspaceId: string; base: string; repo: string; branch: string };
}

export interface SettleJob {
	description: string;
	command: string;
	/** What `ctx.executeTool("monitor", …)` takes: no `untilExit` (#86) — every line is an event (2 s batches), each protocol line one of its own (the job pauses after it), and pi-monitor ≥ aa0f9d5 ends with the last 15 lines it saw, delivered or not, so a long settle keeps its reply tail and CLOSED in the final notice. */
	monitorArgs: { description: string; command: string; persistent: true; ttl_ms: number };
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
	// #86: past pi-monitor's 2 s flush, so the protocol line is an event of its own before the lines after it arrive.
	const pause = Math.max(0.01, (input.pauseMs ?? PROTOCOL_PAUSE_MS) / 1_000);
	const keep = input.keep === true;
	// C1: a pane launch is a split of the ORCHESTRATOR's tab — `tab close` there would close this session's own tab. Only the child's pane goes.
	const paneLaunch = input.topology === "pane";
	const closeVerb = paneLaunch ? "pane close" : "tab close";
	const launchedId = paneLaunch ? pane : tab;
	// The clock is a whole number of seconds (date +%s); 0 ms is a clock that is already past: tests use it to fire at the first poll. Absent → none.
	const hasClock = input.timeoutMs !== undefined;
	const clockSeconds = hasClock ? Math.max(0, Math.ceil(input.timeoutMs! / 1000)) : 0;
	// #64: the cleanup step only for a worktree of ours — a cwd at the launch's convention path (never a record).
	const worktree = input.worktree !== undefined && isConventionWorktreePath(input.cwd) ? input.worktree : undefined;
	const description = `herdr_delegate ${input.name} (${input.cwd})`;
	const command = [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/herdr-delegate.$$.log`,
		`end="$out.end"`,
		// The path carries `$$`, so it is this job's alone: a stale one (a SIGKILLed earlier job whose pid was reused) must not make `mkdir` fail silently.
		'rm -rf "$end"',
		"pid=",
		// The trap covers every exit this shell sees. A SIGKILL of the job (pi-monitor's ttl, a kill -9) cannot run it: that file stays for the OS's tmp cleaner.
		`trap 'rm -f "$out"; rm -rf "$end"' EXIT`,
		// pi-monitor's stop signals the whole process group, this shell and its herdr child alike; a TERM to this shell alone must not orphan the child.
		`trap 'kill "$pid" 2>/dev/null; exit 143' TERM`,
		`herdr=${herdr}`,
		`name=${name}`,
		`pane=${pane}`,
		`tab=${tab}`,
		`poll=${sleep}`,
		`pause=${pause}`,
		`deadline=${hasClock ? `$(( $(date +%s) + ${clockSeconds} ))` : "0"}`,
		`text=$(printf '%b' ${printfArg(input.task)})`,
		...(worktree ? ["removed=0", `wt=${shellQuote(input.cwd)}`, `ws=${shellQuote(worktree.workspaceId)}`, `base=${shellQuote(worktree.base)}`, `repo=${shellQuote(worktree.repo)}`, `branch=${shellQuote(worktree.branch)}`] : []),
		"",
		"# The agent's last clean lines (notice budget: LINES of NOTICE_LINE_CHARS).",
		`agent_lines() { "$herdr" agent read "$name" --source recent-unwrapped --lines ${rawWindowFor(lines)} 2>/dev/null | ${AGENT_LINES_FILTER.replaceAll("LINES", String(lines))}; }`,
		"",
		"# The end step's close: what the launch created, once. Prints CLOSED, or TAB-CLOSE-FAILED with herdr's first answer line (English: every protocol line is, #54).",
		"close() {",
		`  if "$herdr" ${closeVerb} ${launchedId} >"$end/close" 2>&1; then echo '${CLOSED} ${launchedId}'`,
		`  else rc=$?; answer=$(head -n 1 "$end/close"); echo '${TAB_CLOSE_FAILED} ${launchedId} — herdr refused the close: '"\${answer:-herdr exit $rc}"; return 1`,
		"  fi",
		"}",
		"",
		"# The end step, single-shot: the clock, the prompt's own timeout and the watchdog can all get here, and what was launched is",
		"# closed once — the first takes the flag directory, the others leave with the same code. $1: the exit code (1 when the close failed).",
		...(worktree
			? [
					"# #64 (spec D7): the worktree cleanup rule, BEFORE the close. The checkout goes only when it is clean (untracked files count)",
					"# and its HEAD is merged into its base; otherwise it is kept, with its workspace, for a human. Read-only git; never forced.",
					"worktree_kept() {",
					`  echo "${WORKTREE_KEPT} $wt $1"`,
					"  # herdr closes a workspace with its last tab (0.9.5, verified): a plain tab in the checkout takes the agent's place before its tab goes.",
					"  # Without that tab the close below closes the workspace too: said — the checkout stays on disk either way.",
					`  "$herdr" tab create --workspace "$ws" --cwd "$wt" --no-focus >/dev/null 2>&1 || echo "workspace $ws may have closed (its spare tab was not created)"`,
					"}",
					"worktree_cleanup() {",
					`  porcelain=$(git -C "$wt" status --porcelain 2>"$end/git"); rc=$?; reason=$(head -n 1 "$end/git")`,
					`  [ "$rc" -eq 0 ] || { worktree_kept "git: \${reason:-exit $rc}"; return; }`,
					`  [ -z "$porcelain" ] || { worktree_kept dirty; return; }`,
					`  git -C "$wt" merge-base --is-ancestor HEAD "$base" 2>"$end/git"; rc=$?; reason=$(head -n 1 "$end/git")`,
					"  case \"$rc\" in",
					"    0) ;;",
					"    1) worktree_kept unmerged; return;;",
					`    *) worktree_kept "git: \${reason:-exit $rc}"; return;;`,
					"  esac",
					`  if "$herdr" worktree remove --workspace "$ws" >"$end/wt" 2>&1; then removed=1; branch_delete`,
					"  # herdr's refusal: the code on the line, the envelope itself on the job's stderr (the log pi-monitor keeps).",
					"  else",
					`    rc=$?; cat "$end/wt" >&2; err=$(grep -o '"code":"[^"]*"' "$end/wt" | head -n 1 | cut -d'"' -f4); reason=$(head -n 1 "$end/wt")`,
					`    worktree_kept "herdr: \${err:-\${reason:-herdr exit $rc}}"`,
					"  fi",
					"}",
					"# The branch goes as the launch's undo takes it (launch.ts): branch -d, never -D. A leftover branch is a collision for the",
					"# next launch of the same name (resolveWorktreeName), so its refusal is said on the line; the exit code does not change.",
					"branch_delete() {",
					`  if git -C "$repo" branch -d "$branch" >"$end/branch" 2>&1; then echo "${WORKTREE_REMOVED} $wt (branch $branch deleted)"`,
					`  else rc=$?; reason=$(head -n 1 "$end/branch"); echo "${WORKTREE_REMOVED} $wt (branch $branch kept: \${reason:-git exit $rc})"; fi`,
					"}",
			]
			: []),
		"finish() {",
		`  mkdir "$end" 2>/dev/null || exit "$1"`,
		...(worktree ? ["  worktree_cleanup"] : []),
		// #64: a removed worktree took its workspace with it (herdr closes it on `worktree remove`): nothing is left to close.
		...(worktree ? [`  if [ "$removed" = 1 ]; then echo '${CLOSED} ${launchedId}'`, "  else close || exit 1", "  fi"] : ["  close || exit 1"]),
		`  exit "$1"`,
		"}",
		"",
		"# While a herdr child $pid waits on the agent (the prompt, a keep round's wait): the watchdog and the clock, every `poll`.",
		"# Sets `hit` (gone | timeout) when it killed the child for one of them.",
		"supervise() {",
		"  hit=",
		'  while kill -0 "$pid" 2>/dev/null; do',
		"    # Only its own agent_not_found counts: a herdr that cannot be run is not a gone agent. A child that ended by itself is not one",
		"    # either — its own answer decides.",
		// The one unquoted use of the binary was here: with a space in the path the watchdog never ran, and a gone agent settled as `SETTLED unknown`.
		'    if "$herdr" agent get "$name" 2>&1 >/dev/null | grep -q \'"code":"agent_not_found"\'; then',
		'      kill -0 "$pid" 2>/dev/null || break',
		'      kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=; hit=gone; return',
		"    fi",
		`    if [ "$deadline" -gt 0 ] && [ "$(date +%s)" -ge "$deadline" ]; then`,
		'      kill -0 "$pid" 2>/dev/null || break',
		'      kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=; hit=timeout; return',
		"    fi",
		'    kill -0 "$pid" 2>/dev/null || break',
		'    sleep "$poll"',
		"  done",
		"}",
		"",
		"# The protocol line for a child that ended (the prompt or a wait): its herdr answer is in $out, its exit code in $1. Sets `line`.",
		"outcome() {",
		"  code=$1",
		'  if [ "$code" -ne 0 ]; then',
		"    # herdr prints its refusals as a JSON envelope on stderr (exit 1): the code is in the text.",
		`    if grep -q '"code":"agent_blocked"' "$out"; then line='${BLOCKED} ${where}'; return; fi`,
		`    if grep -q '"code":"agent_prompt_stalled"' "$out"; then line='${STALLED} ${where}'; return; fi`,
		`    if grep -q '"code":"timeout"' "$out"; then line='${TIMEOUT} ${where}'; return; fi`,
		`    if grep -q '"code":"agent_not_found"' "$out"; then line='${GONE} ${where}'; return; fi`,
		// #64: `agent_busy` means a live, working agent (someone typed in the child's pane before the job's prompt): never closed by the end step, the tab kept like BLOCKED.
		`    if grep -q '"code":"agent_busy"' "$out"; then line='${REJECTED} ${where} — agent_busy: the agent is working; tab kept'; return; fi`,
		`    err=$(grep -o '"code":"[^"]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`    line="${REJECTED} ${where} — \${err:-herdr exit $code}"`,
		"    return",
		"  fi",
		`  status=$(grep -o '"agent_status":"[a-z]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`  seq=$(grep -o '"completion_seq":[0-9]*' "$out" | head -n 1 | cut -d: -f2)`,
		`  [ -n "$seq" ] || seq=$(grep -o '"state_change_seq":[0-9]*' "$out" | head -n 1 | cut -d: -f2)`,
		"  # Blocked mid-turn (a tool approval): the turn is intact and waits for a human — the tab stays, like after agent_blocked.",
		`  if [ "$status" = '${STATE_BLOCKED}' ]; then line='${BLOCKED} ${where}'; return; fi`,
		`  line="${SETTLED} \${status:-unknown} ${where} \${seq:--}"`,
		"}",
		"",
		"# What the job does with `line`: a settle prints the agent's lines and returns (the caller closes or keeps); the others end the job here.",
		"# `say` prints a protocol line that more lines follow and pauses past pi-monitor's 2 s flush (#86): the line is an event of its own — a burst",
		"# would make it vanish from every notice (the final one keeps only the last 15). What nothing follows (GONE, BLOCKED, STALLED, agent_busy) is",
		"# printed plain: the exit delivers it.",
		"say() { echo \"$line\"; sleep \"$pause\"; }",
		"act() {",
		'  case "$line" in',
		'    SETTLED*) say; agent_lines; return;;',
		'    TIMEOUT*) say; agent_lines; finish 4;;',
		'    GONE*) echo "$line"; exit 3;;',
		'    BLOCKED* | STALLED*) echo "$line"; exit 0;;',
		...(worktree ? ['    REJECTED*" — agent_busy:"*) echo "$line"; exit 4;;'] : []),
		'    REJECTED*) ' + (worktree ? "say; finish 4;;" : 'echo "$line"; exit 4;;'),
		"  esac",
		"}",
		"",
		"# Keep's end line, with the same pause: the round's tail goes out before the next turn's protocol line could join it.",
		`kept() { echo '${KEPT} ${launchedId}'; sleep "$pause"; }`,
		"",
		"# A herdr child $pid ends under the watchdog and the clock: its protocol line is in `line` (a hit ended the job inside).",
		"await() {",
		"  supervise",
		'  case "$hit" in',
		`    gone) line='${GONE} ${where}'; act;;`,
		`    timeout) line='${TIMEOUT} ${where}'; act;;`,
		"  esac",
		'  wait "$pid" 2>/dev/null',
		// `pid=` once the child is reaped: the TERM trap must never kill a stale pid (one the OS reused) while the lines are read or the tab closed.
		'  code=$?; pid=',
		'  outcome "$code"',
		"}",
		"",
		"# 2. The one submission (D3).",
		`"$herdr" agent prompt "$name" "$text" --wait --until ${STATE_IDLE} --until ${STATE_DONE} --until ${STATE_BLOCKED} >"$out" 2>&1 &`,
		"pid=$!",
		"await",
		"act",
		keep ? "# 4. End: what was launched is KEPT for the rounds (5)." : "# 4. End: what the launch created closed.",
		keep ? "kept" : "finish 0",
		...(keep
			? [
					"# 5. Keep rounds: the next turn, then its settle — each under the watchdog and the clock, each with its own notice.",
					"while :; do",
					`  "$herdr" agent wait "$name" --until ${STATE_WORKING} --until ${STATE_BLOCKED} >"$out" 2>&1 &`,
					"  pid=$!",
					"  await",
					"  # The round's turn started: no notice for it (the settle below is the one reported).",
					`  case "$line" in '${SETTLED} ${STATE_WORKING} '*) ;; *) act;; esac`,
					`  "$herdr" agent wait "$name" --until ${STATE_IDLE} --until ${STATE_DONE} --until ${STATE_BLOCKED} >"$out" 2>&1 &`,
					"  pid=$!",
					"  await",
					"  act",
					"  kept",
					"done",
				]
			: []),
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS } };
}
