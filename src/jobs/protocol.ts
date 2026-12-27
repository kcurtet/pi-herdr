/**
 * The settle job's protocol (spec #54 D3/D4; #60): what the script prints, one line each, and how
 * it exits. Pure constants — the builder (settle.ts), the tests and the README all name them from here.
 *
 *   SETTLED <idle|done> <name> <paneId> <tabId> <completionSeq>   the prompt's wait matched an idle or done child
 *   BLOCKED <name> <paneId> <tabId>     the child is blocked (herdr refused the prompt, or it went blocked mid-turn): the tab is kept, a human decides
 *   STALLED <name> <paneId> <tabId>     no working state within 5 s (agent_prompt_stalled): tab kept
 *   GONE <name> <paneId> <tabId>        the agent vanished while the prompt ran (watchdog)
 *   TIMEOUT <name> <paneId> <tabId>     the prompt's --timeout expired
 *   REJECTED <name> <paneId> <tabId> — <code>   any other herdr refusal: herdr's error code, or `herdr exit N` when its stderr carried none
 *   CLOSED <tabId | paneId>             after a settle, what the launch created was closed (a pane launch: its pane)
 *   TAB-CLOSE-FAILED <tabId | paneId> — …   herdr refused that close: herdr_close can retry
 */

export const SETTLED = "SETTLED";
export const STATE_IDLE = "idle";
export const STATE_DONE = "done";
export const STATE_BLOCKED = "blocked";
export const GONE = "GONE";
export const BLOCKED = "BLOCKED";
export const STALLED = "STALLED";
export const TIMEOUT = "TIMEOUT";
export const REJECTED = "REJECTED";
export const CLOSED = "CLOSED";
export const TAB_CLOSE_FAILED = "TAB-CLOSE-FAILED";

/**
 * Exit codes: 0 = the job ended on an expected outcome and its line says which (SETTLED, BLOCKED or STALLED — pi-monitor
 * reports a 0 exit as an ordinary notice: the line itself is the only thing that tells one from the other);
 * 3 gone; 4 the prompt did not run to a settle; 1 the settle stood but the close failed.
 */
export const EXIT_GONE = 3;
export const EXIT_FAILED = 4;

/** pi-monitor's notice budget (its own MAX_LINE_LENGTH): what the job prints stays under it. */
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
