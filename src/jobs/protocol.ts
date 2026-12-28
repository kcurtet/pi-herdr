/**
 * The settle job's protocol (spec #54 D3/D4; #60, #61) and the mailbox jobs' (#63): what the scripts print, one
 * line each, and how they exit. Pure constants — the builders (settle.ts, mailbox.ts), the tests and the README
 * all name them from here.
 *
 *   SETTLED <idle|done> <name> <paneId> <tabId> <completionSeq>   the prompt's wait matched an idle or done child (with `keep`, once per turn)
 *   BLOCKED <name> <paneId> <tabId>     the child is blocked (herdr refused the prompt, or it went blocked mid-turn): the tab is kept, a human decides
 *   STALLED <name> <paneId> <tabId>     no working state within 5 s (agent_prompt_stalled): tab kept
 *   GONE <name> <paneId> <tabId>        the agent vanished while a child of the job waited (watchdog)
 *   TIMEOUT <name> <paneId> <tabId>     the prompt's --timeout expired, or the job's own clock (timeoutMinutes) ran out
 *   REJECTED <name> <paneId> <tabId> — <code>   any other herdr refusal: herdr's error code, or `herdr exit N` when its stderr carried none; a worktree
 *                                          child gets the end step first (#64: the cleanup rule, the close — nothing of value exists) — except `agent_busy`:
 *                                          `— agent_busy: the agent is working; tab kept`, no end step (a live agent is never closed)
 *   CLOSED <tabId | paneId>             after a settle (or a timeout), what the launch created was closed (a pane launch: its pane)
 *   WORKTREE_REMOVED <path> (branch <name> deleted | kept: <git's first line>)   #64, before CLOSED: the child's worktree was clean and merged into its base,
 *                                          herdr removed it (and its workspace), then its branch with `branch -d` (a refusal is said, the code unchanged)
 *   WORKTREE_KEPT <path> <reason>      #64, before CLOSED: dirty | unmerged | git: <first stderr line> | herdr: <code> — the checkout and its workspace stay for a human
 *                                          (+ a line `workspace <ws> may have closed (…)` when the spare tab that keeps that workspace open could not be created)
 *   KEPT <tabId | paneId>               with `keep`, after a settle: what was launched stays for the next turn (herdr_close ends it)
 *   TAB-CLOSE-FAILED <tabId | paneId> — …   herdr refused that close (`herdr refused the close: <its first answer line>`): herdr_close can retry
 *
 *   The mailbox jobs (#63, mailbox.ts) name the receiver (<name>, else <pane>) and exit 0, 3 or 4:
 *   DELIVERED <r> <state>               a herdr_send's message was typed: steering (working) or a new turn (idle|done)
 *   INTERRUPTED <r> <state>             the interrupt's abort settled, the receiver verified idle|done, enter sent: a new turn
 *   INTERRUPT_FAILED <r> — <step> — …  the interrupt stopped at that step; whether the message is in the editor is said
 */

export const SETTLED = "SETTLED";
export const STATE_IDLE = "idle";
export const STATE_DONE = "done";
export const STATE_BLOCKED = "blocked";
/** #61: the keep rounds' first wait — the next turn started. */
export const STATE_WORKING = "working";
export const GONE = "GONE";
export const BLOCKED = "BLOCKED";
export const STALLED = "STALLED";
export const TIMEOUT = "TIMEOUT";
export const REJECTED = "REJECTED";
export const CLOSED = "CLOSED";
export const KEPT = "KEPT";
export const TAB_CLOSE_FAILED = "TAB-CLOSE-FAILED";
/** #64 (spec D7): the worktree cleanup rule at the end step — one of them, before CLOSED, only for a worktree launch. */
export const WORKTREE_REMOVED = "WORKTREE_REMOVED";
export const WORKTREE_KEPT = "WORKTREE_KEPT";
/** #63: the mailbox jobs' lines (mailbox.ts). */
export const DELIVERED = "DELIVERED";
export const INTERRUPTED = "INTERRUPTED";
export const INTERRUPT_FAILED = "INTERRUPT_FAILED";
/** herdr's code once an agent is gone: what `agent get` answers, and what the mailbox job's watchdog probes for. */
export const AGENT_NOT_FOUND = "agent_not_found";

/**
 * Exit codes: 0 = the job ended on an expected outcome and its line says which (SETTLED, BLOCKED or STALLED — pi-monitor
 * reports a 0 exit as an ordinary notice: the line itself is the only thing that tells one from the other);
 * 3 gone; 4 the prompt did not run to a settle (a refusal, or the job's clock); 1 the settle stood but the close failed.
 */
export const EXIT_GONE = 3;
export const EXIT_FAILED = 4;

/** pi-monitor's notice budget (its own MAX_LINE_LENGTH): what the job prints stays under it. */
export const NOTICE_LINE_CHARS = 500;

/**
 * #86: the settle job's pause after a protocol line that more lines follow. pi-monitor flushes its pending events 2 s after the last new line,
 * so a protocol line printed with its lines in one burst never reached the orchestrator as its own event (verified live, aa0f9d5: 20 lines
 * and an exit → ONE notice, the final one, its last 15). Longer than that debounce: the line goes out alone, then the rest follows.
 */
export const PROTOCOL_PAUSE_MS = 2_500;

/** Agent lines the notice carries after a settle (R-60d). */
export const DEFAULT_LINES = 10;
export const MAX_LINES = 12;

/** D16: how pi-monitor gets installed. */
export const MONITOR_INSTALL = "pi install git:github.com/kcurtet/pi-monitor";
/** pi-monitor's maximum ttl (its MAX_TTL_MS): 7 days. */
export const MONITOR_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The monitor wrapper's marker (spec: a job waiting for a human prints it and keeps running). */
export const BLOCKED_MARKER = "::monitor-blocked::";
