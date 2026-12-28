/**
 * v1's rules, per record (#92; spec D25): what one poll's reading means next to the
 * previous one. Pure — the watcher (watcher.ts) does the I/O and delivers what this
 * returns. A settle needs a seen working (idle|done from working); blocked is told from
 * working only; `unknown` is not a change. The clock is the prompt's: the deadline is
 * fixed when the record is seeded (`promptedAt + timeoutMs`), nothing here arms it — it
 * runs through a blocked phase, is disarmed when the agent settles or when it expires
 * (once), and a later working phase has no clock.
 */
import type { AgentStatus } from "../herdr-types.ts";

/** What the watcher remembers of one launched agent between polls. */
export interface Watched {
	/** The status seen at the previous poll: the baseline. `undefined` until the first poll. */
	last: AgentStatus | undefined;
	/** The timeout's deadline (ms since the epoch) while the agent works; `undefined` = no clock running. */
	deadline: number | undefined;
	/** herdr no longer knows the agent (GONE was delivered): never polled again. */
	gone?: boolean;
}

export type Transition =
	| { kind: "none" }
	| { kind: "settled"; state: "idle" | "done" }
	| { kind: "blocked" }
	| { kind: "timeout" };

/** Moves `watched` to the reading `to` (seen at `now`) and says what it means. */
export function advance(watched: Watched, to: AgentStatus, now: number): Transition {
	const from = watched.last;
	if (to !== "unknown") watched.last = to;
	if (to === "idle" || to === "done") {
		watched.deadline = undefined;
		if (from === "working") return { kind: "settled", state: to };
	} else if (to === "blocked" && from === "working") {
		return { kind: "blocked" };
	}
	if (watched.deadline !== undefined && now >= watched.deadline) {
		watched.deadline = undefined;
		return { kind: "timeout" };
	}
	return { kind: "none" };
}
