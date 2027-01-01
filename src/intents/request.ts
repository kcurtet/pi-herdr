/**
 * The idempotent request of `herdr_ask` / `herdr_send` (NUT-190): the optional `requestId` the caller generates
 * (`<caller pane>:<slug>`), what the caller pane's delivery ledger (src/session/deliveries.ts) knows a request by, and the
 * answer to a repeated one. Without an id nothing changes.
 */
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { Receiver } from "./receiver.ts";

/** What became of a request by id. */
export type Delivery = "delivered" | "duplicate";

/** The `requestId` as given: absent, or a non-empty string (trimmed). */
export function parseRequestId(raw: unknown, tool: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string" || raw.trim() === "") {
		throw HerdrToolsError.validation(`${tool} requestId`, "empty — pass a non-empty id (<caller pane>:<slug>), or none");
	}
	return raw.trim();
}

/** What the ledger knows a request by: its target and its id. */
export function requestKey(requestId: string | undefined, target: string): string | undefined {
	return requestId === undefined ? undefined : `${target}\u0000${requestId}`;
}

/** The answer to a repeated request: nothing is typed a second time, and the time of the first delivery is named. */
export function duplicateText(receiver: Receiver, deliveredAt: string): string {
	return `${receiver.label} (${receiver.agent.pane_id}): duplicate — this request was delivered once, at ${deliveredAt}; nothing is typed a second time.`;
}

/**
 * The codes herdr answers a prompt with when it typed NOTHING: the receiver stopped taking prompts between the check and the
 * prompt, or is gone. Only these release a claimed request (NUT-190: the retry is a first delivery); any other failure of the call
 * — a wait that fails once the question entered as steering, a reply lost on the wire, a transport error — keeps the claim: the
 * text may well be in the receiver's pane, and typing it twice is the very harm the id prevents.
 */
export const TYPED_NOTHING = new Set(["agent_blocked", "agent_not_ready", "agent_not_found"]);

/** herdr's codes for a receiver that stopped taking prompts between the check and the prompt (`herdr_send` names its state then). */
export const NOT_FREE = new Set(["agent_blocked", "agent_not_ready"]);

/** Whether a failed call left the receiver untouched (herdr's own word for it). */
export function typedNothing(err: unknown): err is HerdrMethodError {
	return err instanceof HerdrMethodError && TYPED_NOTHING.has(err.code);
}
