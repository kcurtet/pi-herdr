/**
 * v1's rules, per record (#92; spec D25): what one poll's reading means next to the
 * previous one. Pure — the watcher (watcher.ts) does the I/O and delivers what this
 * returns. A settle needs a seen working (idle|done from working); blocked is told from
 * working only; `unknown` is not a change; the timeout bounds a working phase — armed
 * when the agent starts working, disarmed when it settles or expires.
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

/** Moves `watched` to the reading `to` and says what it means; `timeoutMs` undefined = no clock asked. */
export function advance(watched: Watched, to: AgentStatus, opts: { now: number; timeoutMs: number | undefined }): Transition {
	const from = watched.last;
	if (to !== "unknown") watched.last = to;
	if (to === "working") {
		if (from !== "working" && opts.timeoutMs !== undefined) watched.deadline = opts.now + opts.timeoutMs;
	} else if (to === "idle" || to === "done") {
		watched.deadline = undefined;
		if (from === "working") return { kind: "settled", state: to };
	} else if (to === "blocked" && from === "working") {
		return { kind: "blocked" };
	}
	if (watched.deadline !== undefined && opts.now >= watched.deadline) {
		watched.deadline = undefined;
		return { kind: "timeout" };
	}
	return { kind: "none" };
}
