/**
 * The settle job's protocol (spec #54 D3/D4; #60): what the script prints, one line each, and how
 * it exits. Pure constants — the builder (settle.ts), the tests and the README all name them from here.
 *
 *   SETTLED <idle|done|blocked> <name> <paneId> <tabId> <completionSeq>   the prompt's wait matched
 *   BLOCKED <name> <paneId> <tabId>     herdr refused the prompt with agent_blocked: nothing sent, tab kept
 *   STALLED <name> <paneId> <tabId>     no working state within 5 s (agent_prompt_stalled): tab kept
 *   GONE <name> <paneId> <tabId>        the agent vanished while the prompt ran (watchdog)
 *   TIMEOUT <name> <paneId> <tabId>     the prompt's --timeout expired
 *   REJECTED <name> <paneId> <tabId> — <code> — <message>   any other herdr refusal
 *   CLOSED <tabId>                      the tab was closed after a settle
 */

export const SETTLED = "SETTLED";
export const IDLE = "idle";
export const DONE = "done";
export const GONE = "GONE";
export const BLOCKED = "BLOCKED";
export const STALLED = "STALLED";
export const TIMEOUT = "TIMEOUT";
export const REJECTED = "REJECTED";
export const CLOSED = "CLOSED";
export const KEPT = "KEPT";
export const WORKTREE_KEPT = "WORKTREE_KEPT";
export const WORKTREE_REMOVED = "WORKTREE_REMOVED";
export const MATCH = "MATCH";

/** Exit codes: 0 any expected outcome, 3 gone, 4 the prompt did not run to a settle. */
export const EXIT_OK = 0;
export const EXIT_GONE = 3;
export const EXIT_FAILED = 4;

/** pi-monitor's notice budget (its own MAX_EVENTS_PER_NOTICE / MAX_LINE_LENGTH): what the job prints stays under it. */
export const NOTICE_LINES = 15;
export const NOTICE_LINE_CHARS = 500;

/** Agent lines the notice carries after a settle (R-60d). */
export const DEFAULT_LINES = 10;
export const MAX_LINES = 12;

/** D16: how pi-monitor gets installed. */
export const MONITOR_INSTALL = "pi install git:github.com/kcurtet/pi-monitor";
/** pi-monitor's maximum ttl (its MAX_TTL_MS): 7 days. */
export const MONITOR_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The monitor wrapper's marker (spec: a job waiting for a human prints it and keeps running). */
export const BLOCKED_MARKER = "::monitor-blocked::";
