/**
 * The watch job's protocol (spec #54 D5/D6; #62): what the script prints, one line each, besides the
 * settle protocol it shares (`SETTLED`, `GONE` in protocol.ts). Pure constants, in their own module so
 * #61 can grow protocol.ts in parallel.
 *
 *   IDLE <name> <state>          one-shot, agent: the state already matched at start (idle|done|blocked; never a fabricated settle)
   IDLE <pane>                   one-shot, pane: the shell already holds the foreground (nothing was running)
   SETTLED <state> <name> <pane> <completionSeq>   an observed settle (after `working`), then the agent's last clean lines
   DONE <pane>                   the command ended (the shell holds the foreground again), then the pane's last clean lines
   MATCH <pane> <line>           `pane wait-output` matched, then the pane's last clean lines
   GONE <name> <pane> | GONE <pane>   the target vanished while the job watched (watchdog)
 *   FAILED <target> — <reason>  herdr refused or could not answer (its code, or its first stderr line)
 *
 * Exit codes: 0 an expected outcome (the line says which); 3 gone; 4 herdr failed otherwise — as the settle job.
 */

import { EXIT_FAILED, EXIT_GONE } from "./protocol.ts";

export const IDLE = "IDLE";
export const DONE = "DONE";
export const MATCH = "MATCH";
export const FAILED = "FAILED";

export { EXIT_FAILED, EXIT_GONE };

/** The pane poll of the predicate «the command has ended» (spec: 2 s; tests shorten it). */
export const PANE_POLL_MS = 2_000;
/** The poll of the agent watchdog (as the settle job's). */
export const AGENT_POLL_MS = 2_000;
