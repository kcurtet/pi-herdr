/**
 * The mailbox jobs (#63, spec #54 D9): the two forms of `herdr_send` that needed v1's event feed are
 * shell scripts pi-monitor runs, one herdr child at a time, spawned directly so `pid` IS the herdr process
 * (a `monitor_stop` reaches it: nothing leaks). Pure: this module builds strings and never talks to herdr
 * or pi. The shells follow watch.ts: herdr's envelopes parsed with grep, a backgrounded `agent wait` under
 * a watchdog that polls `agent get`, so a receiver that vanishes is `GONE`, never a hang.
 *
 *   queued send: agent wait <pane> --until working --until idle --until done → agent prompt <pane> <text>
 *     DELIVERED <r> <state>      submitted: steering when the wait matched working, a new turn when idle|done
 *                                 («delivered» means typed, not read)
 *     REJECTED agent_blocked <r> the receiver turned blocked before the prompt: nothing typed, not re-queued
 *     REJECTED <r> — <code>     any other herdr refusal (its code, or its first stderr line)
 *     GONE <r> <pane>           the receiver vanished while the job waited
 *   interrupt: agent get (working → the interrupt; idle|done → the message as a new turn; else nothing is typed)
 *              → pane send-text → pane send-keys esc → grace → agent wait <pane> --until idle --until done
 *              → agent get → pane send-keys enter
 *     INTERRUPTED <r> <state>   the abort settled, the receiver verified idle|done, enter sent: a new turn
 *     INTERRUPT_FAILED <r> — …  the step and the reason; whether the message is still in the editor is said
 *     DELIVERED <r> <idle|done>  the receiver had settled by the time the job ran: the message as a new turn, no esc
 *     REJECTED agent_blocked <r> the settled receiver turned blocked before the prompt: nothing typed
 *
 * Exit codes as the settle job's: 0 the expected outcome; 3 gone; 4 herdr refused or the receiver's state
 * stopped the sequence (the line says which).
 */

import { AGENT_NOT_FOUND, DELIVERED, EXIT_FAILED, EXIT_GONE, GONE, INTERRUPTED, INTERRUPT_FAILED, MONITOR_MAX_TTL_MS, REJECTED, STATE_BLOCKED, STATE_DONE, STATE_IDLE, STATE_WORKING } from "./protocol.ts";
import { shellQuote } from "./settle.ts";
import { failFn, watchdog, type Watchdog } from "./watch.ts";

/** The grace between the `esc` and the wait for the settle (spec D9: 5 s; tests shorten it). */
export const INTERRUPT_GRACE_MS = 5_000;
/** The watchdog's poll while the job waits (spec: 2 s; tests shorten it). */
export const MAILBOX_POLL_MS = 2_000;
/**
 * How many times the submission is tried again while the receiver answers `agent_not_ready` (still launching:
 * idle with `launch_pending`, a state predicate matches at once but the prompt is refused): one per poll, 20 s.
 */
export const LAUNCH_RETRIES = 10;

/** What `ctx.executeTool("monitor", …)` takes: one-shot, persistent for the maximum TTL (the settle job's). */
export interface MailboxJob {
	description: string;
	command: string;
	monitorArgs: { description: string; command: string; persistent: true; ttl_ms: number; untilExit: true };
}

interface JobBase {
	/** The receiver's pane: the target of every herdr call (stable, where a name can be reused). */
	paneId: string;
	/** How the protocol lines name the receiver: its name, else its pane. */
	label: string;
	/** The framed text: it travels inside the command, quoted. */
	text: string;
	/** The herdr binary (an absolute path, or a name on PATH). */
	herdrBin?: string;
	/** The watchdog's poll: default 2 s; tests shorten it. */
	pollMs?: number;
}

export type QueuedSendInput = JobBase;

export interface InterruptInput extends JobBase {
	/** The grace between the `esc` and the wait (default 5 s; tests shorten it). */
	graceMs?: number;
}

const seconds = (ms: number): string => String(Math.max(0.01, ms / 1_000));

function base(input: JobBase): { herdr: string; pane: string; label: string; text: string; poll: string } {
	return {
		herdr: shellQuote(input.herdrBin?.trim() || "herdr"),
		pane: shellQuote(input.paneId),
		label: shellQuote(input.label),
		text: shellQuote(input.text),
		poll: seconds(input.pollMs ?? MAILBOX_POLL_MS),
	};
}

/** The shell helpers over herdr's envelopes: `status_of` reads the status of the envelope in $1 into `status`; `info_of` runs `agent get` into `info` with its exit code in `code`; `submit` types the message, trying again `LAUNCH_RETRIES` times while the receiver is still launching (exit 0 submitted; else 1 with herdr's last answer in `$out`). */
const FUNCTIONS = [
	'status_of() { status=$(printf \'%s\' "$1" | grep -o \'"agent_status":"[a-z]*"\' | head -n 1 | cut -d\'"\' -f4); }',
	"info_of() { info=$(\"$herdr\" agent get \"$pane\" 2>&1); code=$?; }",
	`submit() { tries=0; while ! "$herdr" agent prompt "$pane" "$text" >"$out" 2>&1; do grep -q '"code":"agent_not_ready"' "$out" || return 1; tries=$((tries + 1)); [ "$tries" -lt ${LAUNCH_RETRIES} ] || return 1; sleep "$poll"; done; return 0; }`,
];

/** The head every mailbox job shares: the temp file (`$out`, named after `prefix` when mktemp fails), the child's pid, the traps (a TERM to this shell alone must not orphan the child). */
function head(prefix: string, vars: ReturnType<typeof base>): string[] {
	const { herdr, pane, label, text, poll } = vars;
	return [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/${prefix}.$$.log`,
		"pid=",
		`trap 'rm -f "$out"' EXIT`,
		`trap 'kill "$pid" 2>/dev/null; exit 143' TERM`,
		`herdr=${herdr}`,
		`pane=${pane}`,
		`label=${label}`,
		`text=${text}`,
		`poll=${poll}`,
	];
}

/**
 * The queued send (spec D9): a `herdr_send` to a receiver that is blocked or still launching. The wait is a
 * state predicate, so a receiver already free (idle|done) returns at once and the message is a new turn;
 * one that turns working gets it as steering. The prompt is the single submission: refused `agent_blocked`
 * (the receiver turned blocked in between) → `REJECTED agent_blocked <r>`, exit 4, nothing typed and not
 * re-queued (the orchestrator decides).
 */
export function queuedSendJob(input: QueuedSendInput): MailboxJob {
	const vars = base(input);
	const { herdr, pane, label } = vars;
	const description = `herdr_send → ${input.label} (${input.paneId})`;
	const watchdogLines: Watchdog = { herdr, probe: `agent get ${pane}`, notFound: AGENT_NOT_FOUND, gone: `${GONE} ${label} ${pane}`, sleep: vars.poll, step: "agent wait" };
	const command = [
		...head("herdr-send", vars),
		...failFn(REJECTED, label),
		...FUNCTIONS,
		// 1. The receiver's first working, or its idle|done (under the gone watchdog: an orphaned wait on a vanished agent never exits by itself).
		`"$herdr" agent wait "$pane" --until ${STATE_WORKING} --until ${STATE_IDLE} --until ${STATE_DONE} >"$out" 2>&1 &`,
		"pid=$!",
		...watchdog(watchdogLines),
		// pid= once the child is reaped: the TERM trap must never kill a stale pid (one the OS reused).
		"pid=",
		`status_of "$(cat "$out")"`,
		`[ -n "$status" ] || fail "agent wait" "$(cat "$out")"`,
		// 2. The single submission (retried only while the receiver is still launching). Delivered means typed, not read.
		`if submit; then echo "${DELIVERED} ${label} $status"; exit 0; fi`,
		`if grep -q '"code":"agent_blocked"' "$out"; then echo '${REJECTED} agent_blocked ${label}'; exit ${EXIT_FAILED}; fi`,
		`fail "agent prompt" "$(cat "$out")"`,
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true } };
}

/**
 * The interrupt (spec D9): the message in the receiver's editor (no enter), `esc` aborts the tool call in
 * course, a grace, the settle waited for, then `enter` — with pi 1.12 the abort leaves the message in the editor
 * unsent, so the enter makes it a new turn. Two guards: only a receiver VERIFIED working gets its editor touched
 * (an esc to an idle or blocked pi would clear it), and the enter goes only to one VERIFIED idle|done after the wait.
 *
 * Why the job verifies the state again at step 0: the tool verified `working` before starting the job, but
 * pi-monitor starts it asynchronously, and by the time its first command runs that verification is stale (the
 * receiver may have settled in between). So step 0 is the job's own authority, and it does what the tool does
 * for a receiver that is not working: idle|done → the message as a new turn (`DELIVERED`, no esc); blocked →
 * nothing typed, `INTERRUPT_FAILED` (the orchestrator decides).
 */
export function interruptJob(input: InterruptInput): MailboxJob {
	const vars = base(input);
	const { herdr, pane, label } = vars;
	const grace = seconds(input.graceMs ?? INTERRUPT_GRACE_MS);
	const description = `herdr_send interrupt → ${input.label} (${input.paneId})`;
	const watchdogLines: Watchdog = { herdr, probe: `agent get ${pane}`, notFound: AGENT_NOT_FOUND, gone: `${GONE} ${label} ${pane}`, sleep: vars.poll, step: "agent wait" };
	const command = [
		...head("herdr-interrupt", vars),
		`grace=${grace}`,
		...failFn(INTERRUPT_FAILED, label),
		...FUNCTIONS,
		// 0. The job's own verification (the tool's is stale by now). working → the interrupt; idle|done → the message as a new turn, as the tool delivers it; anything else → nothing typed.
		`info_of`,
		`if [ "$code" -ne 0 ]; then`,
		`  if printf '%s' "$info" | grep -q '"code":"${AGENT_NOT_FOUND}"'; then echo '${GONE} ${label} ${pane}'; exit ${EXIT_GONE}; fi`,
		`  fail "agent get (exit $code)" "$info"`,
		"fi",
		`status_of "$info"`,
		`case "$status" in`,
		`  ${STATE_WORKING}) ;;`,
		`  ${STATE_IDLE} | ${STATE_DONE})`,
		`    if submit; then echo "${DELIVERED} ${label} $status"; exit 0; fi`,
		`    if grep -q '"code":"agent_blocked"' "$out"; then echo '${REJECTED} agent_blocked ${label}'; exit ${EXIT_FAILED}; fi`,
		`    fail "agent prompt (nada tecleado)" "$(cat "$out")"`,
		`    ;;`,
		`  ${STATE_BLOCKED}) echo "${INTERRUPT_FAILED} ${label} — está bloqueado: nada tecleado, sin esc"; exit ${EXIT_FAILED};;`,
		`  *) echo "${INTERRUPT_FAILED} ${label} — está \${status:-unknown}: nada tecleado, sin esc"; exit ${EXIT_FAILED};;`,
		"esac",
		// 1. The message in the editor, no enter. Refused: nothing was typed, the editor untouched (said: the line always says whether the message is in the editor).
		`"$herdr" pane send-text "$pane" "$text" >"$out" 2>&1 || fail "pane send-text (exit $?) — nada tecleado" "$(cat "$out")"`,
		// 2. The esc aborts the tool call in course: the turn settles with the message still in the editor.
		`"$herdr" pane send-keys "$pane" esc >"$out" 2>&1 || fail "pane send-keys esc (exit $?) — el mensaje quedó en su editor" "$(cat "$out")"`,
		// 3. The grace, then the settle (under the gone watchdog).
		`sleep "$grace"`,
		`"$herdr" agent wait "$pane" --until ${STATE_IDLE} --until ${STATE_DONE} >"$out" 2>&1 &`,
		"pid=$!",
		...watchdog(watchdogLines),
		"pid=",
		// 4. The enter only to a receiver verified idle|done (asked again: a wait answer is never acted upon).
		`info_of`,
		`if [ "$code" -ne 0 ]; then`,
		`  if printf '%s' "$info" | grep -q '"code":"${AGENT_NOT_FOUND}"'; then echo '${GONE} ${label} ${pane}'; exit ${EXIT_GONE}; fi`,
		`  fail "agent get (exit $code) — el mensaje sigue en su editor" "$info"`,
		"fi",
		`status_of "$info"`,
		`case "$status" in`,
		`  ${STATE_IDLE} | ${STATE_DONE}) ;;`,
		`  *) echo "${INTERRUPT_FAILED} ${label} — \${status:-unknown}: el mensaje sigue en su editor, sin enter (solo se le envía a un receptor idle|done; con blocked, espera al humano y un enter con herdr_keys lo envía después)"; exit ${EXIT_FAILED};;`,
		"esac",
		`"$herdr" pane send-keys "$pane" enter >"$out" 2>&1 || fail "pane send-keys enter — el mensaje sigue en su editor: un enter con herdr_keys lo envía" "$(cat "$out")"`,
		`echo "${INTERRUPTED} ${label} $status"`,
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true } };
}
