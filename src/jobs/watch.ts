/**
 * The watch jobs (#62, spec #54 D5/D6): one shell script per target that pi-monitor runs. Every event is
 * one protocol line (watch-protocol.ts) followed by the target's last clean lines (agent-lines.ts). A
 * watcher never kills, closes or prompts anything, and never times out: pi-monitor's stop or its TTL
 * are the only ends (persistent, the maximum TTL). One-shot jobs exit after their first event; `keep`
 * jobs loop. The handshakes mirror the settle job (settle.ts): herdr's envelopes parsed with grep,
 * a backgrounded `wait` under a watchdog that polls so a target that vanishes is `GONE`, never a hang.
 */

import { DEFAULT_LINES, MAX_LINES, MONITOR_MAX_TTL_MS, NOTICE_LINE_CHARS } from "./protocol.ts";
import { readLinesStep } from "./agent-lines.ts";
import { shellQuote } from "./settle.ts";
import { AGENT_POLL_MS, EXIT_FAILED, EXIT_GONE, FAILED, PANE_POLL_MS } from "./watch-protocol.ts";

/** What pi-monitor is told: persistent (no deadline) for the maximum TTL; `untilExit` only when the job ends by itself. */
export interface WatchJob {
	description: string;
	command: string;
	monitorArgs: { description: string; command: string; persistent: true; ttl_ms: number; untilExit: boolean };
}

interface JobBase {
	/** The herdr binary (an absolute path, or a name on PATH); default `herdr`. */
	herdrBin?: string;
	/** The poll of the watchdog (and of the pane predicate): default 2 s; tests shorten it. */
	pollMs?: number;
	/** Clean lines printed after the protocol line (default 10, at most 12). */
	lines?: number;
	/** false (default): the job exits after its first event; true: it loops until stopped. */
	keep?: boolean;
}

export interface AgentWatchInput extends JobBase {
	/** The agent's name, for the protocol lines. */
	name: string;
	/** The agent's pane: the target of every herdr call (stable, where a name can be reused). */
	paneId: string;
}

export interface PaneWatchInput extends JobBase {
	paneId: string;
	/** `pane wait-output` instead of the foreground predicate, with herdr_run's waitOutput semantics. */
	match?: { type: "substring" | "regex"; value: string };
}

/** herdr_run's waitOutput: the latest 40 lines of the pane (source recent), no timeout. */
const WAIT_OUTPUT_LINES = 40;

function base(input: JobBase, defaultPollMs: number): { herdr: string; sleep: string; lines: number; untilExit: boolean } {
	return {
		herdr: shellQuote(input.herdrBin?.trim() || "herdr"),
		sleep: String(Math.max(0.01, (input.pollMs ?? defaultPollMs) / 1_000)),
		lines: Math.max(1, Math.min(MAX_LINES, input.lines ?? DEFAULT_LINES)),
		untilExit: input.keep !== true,
	};
}

/** The shell function `fail <step> <envelope>`: `<verb> <target> — <step>: <reason>` and exit 4 (herdr's envelope code, else its first line). The watch jobs' verb is `FAILED`; the mailbox jobs' (mailbox.ts) `REJECTED` or `INTERRUPT_FAILED`. */
export function failFn(verb: string, target: string): string[] {
	return [
		"fail() {",
		`  reason=$(printf '%s' "$2" | grep -o '"code":"[a-z_]*"' | head -n 1 | cut -d'"' -f4)`,
		`  [ -n "$reason" ] || reason=$(printf '%s' "$2" | head -n 1 | cut -c1-200)`,
		`  echo "${verb} ${target} — $1: \${reason:-sin salida}"; exit ${EXIT_FAILED}`,
		"}",
	];
}

export interface Watchdog {
	herdr: string;
	/** The herdr call whose stderr says not-found once the target is gone (`agent get <pane>` / `pane process-info --pane <pane>`). */
	probe: string;
	notFound: string;
	/** The `GONE …` line. */
	gone: string;
	sleep: string;
	/** The step's name in a `FAILED` line (the herdr command that was waited under it). */
	step: string;
}

/** A backgrounded herdr call under the watchdog: while it runs, `probe` (a herdr call whose stderr says not-found) must keep silent; else the call is killed and the job is `GONE`. Leaves the call's output in $out and its exit code in $code. */
export function watchdog(w: Watchdog): string[] {
	const { herdr, probe, notFound, gone, sleep } = w;
	return [
		'while kill -0 "$pid" 2>/dev/null; do',
		`  if ${herdr} ${probe} 2>&1 >/dev/null | grep -q '"code":"${notFound}"'; then`,
		// A call that ended by itself in this instant (already reaped: kill -0 fails) is not a gone target.
		'    kill -0 "$pid" 2>/dev/null || break',
		// $pid is the herdr call itself (backgrounded directly, never under a subshell): the kill reaches it. An orphaned `wait` on a vanished target never exits by itself.
		'    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null',
		`    echo '${gone}'; exit ${EXIT_GONE}`,
		"  fi",
		`  sleep ${sleep}`,
		"done",
		// The call's own exit code (a wait that ended by itself right as the target vanished fails with it: timeout, a broken pipe).
		'wait "$pid" 2>/dev/null; code=$?',
		'if [ "$code" -ne 0 ]; then',
		// The target is asked once more before FAILED.
		`  if grep -q '"code":"${notFound}"' "$out" || ${herdr} ${probe} 2>&1 >/dev/null | grep -q '"code":"${notFound}"'; then echo '${gone}'; exit ${EXIT_GONE}; fi`,
		`  fail "${w.step} (exit $code)" "$(cat "$out")"`,
		"fi",
	];
}

/**
 * The agent job. One-shot: `agent get` first — already idle|done|blocked (or unknown: a state that never
 * settles) is `IDLE <name> <state>`, nothing is waited and no settle is fabricated (D5); working is
 * waited to its settle. keep: waits for `working` whatever the state now, then the settle, prints, loops.
 */
export function agentWatchJob(input: AgentWatchInput): WatchJob {
	const { herdr, sleep, lines, untilExit } = base(input, AGENT_POLL_MS);
	const name = shellQuote(input.name);
	const pane = shellQuote(input.paneId);
	const read = readLinesStep(herdr, "agent", pane, lines);
	const target = `${name} ${pane}`;
	const description = `herdr_watch ${input.name} (${input.paneId})`;
	const command = [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/herdr-watch.$$.log`,
		// The trap covers every exit this shell sees; a SIGKILL (pi-monitor's stop, its TTL) cannot run it: that file stays for the OS's tmp cleaner.
		`trap 'rm -f "$out"' EXIT`,
		...failFn(FAILED, target),
		// `agent wait` with the --until values $@, under the watchdog: the agent's envelope in $out when it returns. Backgrounded directly, so that the watchdog's kill is the herdr call's.
		`wait_agent() {`,
		`  ${herdr} agent wait ${pane} "$@" >"$out" 2>&1 &`,
		'  pid=$!',
		...watchdog({ herdr, probe: `agent get ${pane}`, notFound: "agent_not_found", gone: `GONE ${target}`, sleep, step: "agent wait" }).map((l) => `  ${l}`),
		"}",
		// An observed settle: the wait's envelope is in $out. completion_seq only once settled; blocked has none.
		"report() {",
		`  status=$(grep -o '"agent_status":"[a-z]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`  [ -n "$status" ] || fail "agent wait" "$(cat "$out")"`,
		`  seq=$(grep -o '"completion_seq":[0-9]*' "$out" | head -n 1 | cut -d: -f2)`,
		`  echo "SETTLED $status ${target} \${seq:--}"`,
		`  ${read}`,
		"}",
		...(input.keep
			? [
					// keep: wait for a turn to start whatever the state now (a state predicate: at once if already working), then its settle.
					"while :; do",
					"  wait_agent --until working",
					"  wait_agent --until idle --until done --until blocked",
					"  report",
					"done",
				]
			: [
					// The state at start decides: a settled (or unknown) agent is IDLE and nothing is waited; working is waited to its settle.
					`info=$(${herdr} agent get ${pane} 2>&1); code=$?`,
					`if [ "$code" -ne 0 ]; then`,
					`  if printf '%s' "$info" | grep -q '"code":"agent_not_found"'; then echo 'GONE ${target}'; exit ${EXIT_GONE}; fi`,
					`  fail "agent get (exit $code)" "$info"`,
					"fi",
					`status=$(printf '%s' "$info" | grep -o '"agent_status":"[a-z]*"' | head -n 1 | cut -d'"' -f4)`,
					'case "$status" in',
					"  working) wait_agent --until idle --until done --until blocked; report ;;",
					`  *) echo "IDLE ${name} \${status:-unknown}"; exit 0 ;;`,
					"esac",
				]),
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit } };
}

/** `matched_line` is the first key of the result (seen live), JSON-escaped: the escaped content (an outer group around the repeated one: alone, a repeated group captures only its last iteration), then `\"` and `\\` unescaped. */
const MATCHED_LINE = String.raw`line=$(sed -n 's/.*"result":{"matched_line":"\(\([^"\\]\|\\.\)*\)".*/\1/p' "$out" | sed 's/\\"/"/g; s/\\\\/\\/g')`;

/**
 * The pane job. Default: the predicate «the command has ended» — the shell holds the foreground again,
 * as a set (the process group and every foreground pid are the shell's pid; without a shell pid, no
 * foreground process at all), polled every 2 s. Already at its prompt at start is `IDLE <pane>`;
 * otherwise `DONE <pane>` when the shell is back. keep: after a DONE, waits until the foreground leaves
 * the shell again, then for its return, loops. With `match`: `pane wait-output` (herdr_run's waitOutput
 * semantics) under the watchdog → `MATCH <pane> <line>`; one-shot only (keep + match is refused here, and by the intent with the orchestrator's text).
 */
export function paneWatchJob(input: PaneWatchInput): WatchJob {
	if (input.keep && input.match) throw new Error("paneWatchJob: keep with match — wait-output has no cursor, a second wait would re-match the same line (ruling 1)");
	const { herdr, sleep, lines, untilExit } = base(input, PANE_POLL_MS);
	const pane = shellQuote(input.paneId);
	const read = readLinesStep(herdr, "pane", pane, lines);
	const description = `herdr_watch pane ${input.paneId}`;
	const processInfo = `pane process-info --pane ${pane}`;
	const head = [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/herdr-watch.$$.log`,
		`trap 'rm -f "$out"' EXIT`,
		...failFn(FAILED, pane),
		// The foreground of the pane in $fgs (its process group and every foreground pid, space-separated) and $shell_pid; a closed pane is GONE, any other refusal FAILED.
		"foreground() {",
		`  info=$(${herdr} ${processInfo} 2>&1); code=$?`,
		`  if [ "$code" -ne 0 ]; then`,
		`    if printf '%s' "$info" | grep -q '"code":"pane_not_found"'; then echo 'GONE ${pane}'; exit ${EXIT_GONE}; fi`,
		`    fail "pane process-info (exit $code)" "$info"`,
		"  fi",
		`  shell_pid=$(printf '%s' "$info" | grep -o '"shell_pid":[0-9]*' | head -n 1 | cut -d: -f2)`,
		`  pgid=$(printf '%s' "$info" | grep -o '"foreground_process_group_id":[0-9]*' | head -n 1 | cut -d: -f2)`,
		String.raw`  pids=$(printf '%s' "$info" | grep -o '"pid":[0-9]*' | cut -d: -f2 | tr '\n' ' ')`,
		'  fgs="$pgid $pids"',
		"}",
		// «The command has ended»: every foreground value is the shell's pid (none at all when there is no shell pid).
		"at_shell() {",
		'  if [ -z "$shell_pid" ]; then [ -z "$pids" ]; return; fi',
		'  for p in $fgs; do [ "$p" = "$shell_pid" ] || return 1; done',
		"  return 0",
		"}",
	];
	const match = input.match;
	const body = match
		? [
				// `pane wait-output` as herdr_run's waitOutput, under the watchdog (backgrounded directly: its kill reaches the call): a pane closed while it waits is GONE, never a hang.
				`  ${herdr} pane wait-output ${pane} ${match.type === "regex" ? "--regex" : "--match"} ${shellQuote(match.value)} --source recent --lines ${WAIT_OUTPUT_LINES} >"$out" 2>&1 &`,
				"  pid=$!",
				...watchdog({ herdr, probe: processInfo, notFound: "pane_not_found", gone: `GONE ${pane}`, sleep, step: "pane wait-output" }),
				`  ${MATCHED_LINE}`,
				`  [ -n "$line" ] || fail "pane wait-output" "sin matched_line"`,
				// The whole protocol line under the notice budget: the matched line can be long.
				String.raw`  printf '%s\n' "MATCH ${pane} $line" | LC_ALL=C.UTF-8 cut -c1-${NOTICE_LINE_CHARS}`,
				`  ${read}`,
			]
		: [
				"foreground",
				...(input.keep
					? [
							// keep: at the prompt, wait until the foreground leaves the shell; busy, wait for its return — then DONE, and again.
							"while :; do",
							`  while at_shell; do sleep ${sleep}; foreground; done`,
							`  while sleep ${sleep}; foreground; ! at_shell; do :; done`,
							`  echo "DONE ${pane}"`,
							`  ${read}`,
							"done",
						]
					: [
							`  if at_shell; then echo "IDLE ${pane}"; exit 0; fi`,
							`  while sleep ${sleep}; foreground; ! at_shell; do :; done`,
							`  echo "DONE ${pane}"`,
							`  ${read}`,
						]),
			];
	const command = [...head, ...body].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit } };
}
