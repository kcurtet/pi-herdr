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
 *   interrupt: agent get (working, else nothing is typed) → pane send-text → pane send-keys esc → grace →
 *              agent wait <pane> --until idle --until done → agent get → pane send-keys enter
 *     INTERRUPTED <r> <state>   the abort settled, the receiver verified idle|done, enter sent: a new turn
 *     INTERRUPT_FAILED <r> — …  the step and the reason; whether the message is still in the editor is said
 *     DELIVERED <r> <idle|done>  the receiver had settled by the time the job ran: the message as a new turn, no esc
 *
 * Exit codes as the settle job's: 0 the expected outcome; 3 gone; 4 herdr refused or the receiver's state
 * stopped the sequence (the line says which).
 */

import { EXIT_FAILED, EXIT_GONE, MONITOR_MAX_TTL_MS, REJECTED, STATE_DONE, STATE_IDLE, STATE_WORKING } from "./protocol.ts";
import { shellQuote } from "./settle.ts";
import { watchdog, type Watchdog } from "./watch.ts";

export const DELIVERED = "DELIVERED";
export const INTERRUPTED = "INTERRUPTED";
export const INTERRUPT_FAILED = "INTERRUPT_FAILED";

/** The grace between the `esc` and the wait for the settle (spec D9: 5 s; tests shorten it). */
export const INTERRUPT_GRACE_MS = 5_000;
/** The watchdog's poll while the job waits (spec: 2 s; tests shorten it). */
export const MAILBOX_POLL_MS = 2_000;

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

export interface QueuedSendInput extends JobBase {}

export interface InterruptInput extends JobBase {
	/** The grace between the `esc` and the wait (default 5 s; tests shorten it). */
	graceMs?: number;
}

const seconds = (ms: number): string => String(Math.max(0.01, ms / 1_000));

function base(input: JobBase): { herdr: string; pane: string; r: string; text: string; poll: string } {
	return {
		herdr: shellQuote(input.herdrBin?.trim() || "herdr"),
		pane: shellQuote(input.paneId),
		r: shellQuote(input.label),
		text: shellQuote(input.text),
		poll: seconds(input.pollMs ?? MAILBOX_POLL_MS),
	};
}

/** `agent get`'s status, as a shell function over an envelope in $1: sets `status`. */
const STATUS_OF = ['status_of() { status=$(printf \'%s\' "$1" | grep -o \'"agent_status":"[a-z]*"\' | head -n 1 | cut -d\'"\' -f4); }', "info_of() { info=$(\"$herdr\" agent get \"$pane\" 2>&1); code=$?; }"];

/**
 * A herdr refusal, in the job's verb: `$1` the step, `$2` the envelope. The code is in the text (herdr prints
 * its refusals as JSON on stderr, exit 1); without one, its first line. Exit 4.
 */
function failFn(verb: typeof REJECTED | typeof INTERRUPT_FAILED, r: string): string[] {
	return [
		"fail() {",
		`  reason=$(printf '%s' "$2" | grep -o '"code":"[a-z_]*"' | head -n 1 | cut -d'"' -f4)`,
		`  [ -n "$reason" ] || reason=$(printf '%s' "$2" | head -n 1 | cut -c1-200)`,
		`  echo "${verb} ${r} — $1: \${reason:-sin salida}"; exit ${EXIT_FAILED}`,
		"}",
	];
}

/** The head every mailbox job shares: temp file, the child's pid, the traps (a TERM to this shell alone must not orphan the child). */
function head(job: { out: string }, vars: ReturnType<typeof base>): string[] {
	const { herdr, pane, r, text, poll } = vars;
	return [
		"set -u",
		`out=$(mktemp 2>/dev/null) || out=/tmp/${job.out}.$$.log`,
		"pid=",
		`trap 'rm -f "$out"' EXIT`,
		`trap 'kill "$pid" 2>/dev/null; exit 143' TERM`,
		`herdr=${herdr}`,
		`pane=${pane}`,
		`r=${r}`,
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
	const { herdr, pane, r } = vars;
	const description = `herdr_send → ${input.label} (${input.paneId})`;
	const watchdogLines: Watchdog = { herdr, probe: `agent get ${pane}`, notFound: "agent_not_found", gone: `GONE ${r} ${pane}`, sleep: vars.poll, step: "agent wait" };
	const command = [
		...head({ out: "herdr-send" }, vars),
		...failFn(REJECTED, r),
		...STATUS_OF,
		// 1. The receiver's first working, or its idle|done (under the gone watchdog: an orphaned wait on a vanished agent never exits by itself).
		`"$herdr" agent wait "$pane" --until ${STATE_WORKING} --until ${STATE_IDLE} --until ${STATE_DONE} >"$out" 2>&1 &`,
		"pid=$!",
		...watchdog(watchdogLines),
		// pid= once the child is reaped: the TERM trap must never kill a stale pid (one the OS reused).
		"pid=",
		`status=$(grep -o '"agent_status":"[a-z]*"' "$out" | head -n 1 | cut -d'"' -f4)`,
		`[ -n "$status" ] || fail "agent wait" "$(cat "$out")"`,
		// 2. The single submission. Delivered means typed, not read.
		`if "$herdr" agent prompt "$pane" "$text" >"$out" 2>&1; then echo "${DELIVERED} ${r} $status"; exit 0; fi`,
		`if grep -q '"code":"agent_blocked"' "$out"; then echo '${REJECTED} agent_blocked ${r}'; exit ${EXIT_FAILED}; fi`,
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
	const { herdr, pane, r } = vars;
	const grace = seconds(input.graceMs ?? INTERRUPT_GRACE_MS);
	const description = `herdr_send interrupt → ${input.label} (${input.paneId})`;
	const watchdogLines: Watchdog = { herdr, probe: `agent get ${pane}`, notFound: "agent_not_found", gone: `GONE ${r} ${pane}`, sleep: vars.poll, step: "agent wait" };
	const command = [
		...head({ out: "herdr-interrupt" }, vars),
		`grace=${grace}`,
		...failFn(INTERRUPT_FAILED, r),
		...STATUS_OF,
		// 0. The job's own verification (the tool's is stale by now). working → the interrupt; idle|done → the message as a new turn, as the tool delivers it; anything else → nothing typed.
		`info_of`,
		`if [ "$code" -ne 0 ]; then`,
		`  if printf '%s' "$info" | grep -q '"code":"agent_not_found"'; then echo 'GONE ${r} ${pane}'; exit ${EXIT_GONE}; fi`,
		`  fail "agent get (exit $code)" "$info"`,
		"fi",
		`status_of "$info"`,
		`case "$status" in`,
		`  ${STATE_WORKING}) ;;`,
		`  ${STATE_IDLE} | ${STATE_DONE})`,
		`    if "$herdr" agent prompt "$pane" "$text" >"$out" 2>&1; then echo "${DELIVERED} ${r} $status"; exit 0; fi`,
		`    if grep -q '"code":"agent_blocked"' "$out"; then echo '${REJECTED} agent_blocked ${r}'; exit ${EXIT_FAILED}; fi`,
		`    fail "agent prompt (nada tecleado)" "$(cat "$out")"`,
		`    ;;`,
		`  blocked) echo "${INTERRUPT_FAILED} ${r} — está bloqueado: nada tecleado, sin esc"; exit ${EXIT_FAILED};;`,
		`  *) echo "${INTERRUPT_FAILED} ${r} — está \${status:-unknown}: nada tecleado, sin esc"; exit ${EXIT_FAILED};;`,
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
		`  if printf '%s' "$info" | grep -q '"code":"agent_not_found"'; then echo 'GONE ${r} ${pane}'; exit ${EXIT_GONE}; fi`,
		`  fail "agent get (exit $code) — el mensaje sigue en su editor" "$info"`,
		"fi",
		`status_of "$info"`,
		`case "$status" in`,
		`  ${STATE_IDLE} | ${STATE_DONE}) ;;`,
		`  *) echo "${INTERRUPT_FAILED} ${r} — \${status:-unknown}: el mensaje sigue en su editor, sin enter (solo se le envía a un receptor idle|done; con blocked, espera al humano y un enter con herdr_keys lo envía después)"; exit ${EXIT_FAILED};;`,
		"esac",
		`"$herdr" pane send-keys "$pane" enter >"$out" 2>&1 || fail "pane send-keys enter — el mensaje sigue en su editor: un enter con herdr_keys lo envía" "$(cat "$out")"`,
		`echo "${INTERRUPTED} ${r} $status"`,
	].join("\n");
	return { description, command, monitorArgs: { description, command, persistent: true, ttl_ms: MONITOR_MAX_TTL_MS, untilExit: true } };
}
