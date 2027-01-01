/**
 * `herdr_send({to, text})` (spec #91 D27): leave a message to another agent, without waiting for an
 * answer. The bus is herdr and the mailbox is direct: no queue, no job. The receiver's state is
 * VERIFIED (`agent.get`) before anything is typed, and the answer follows it:
 *
 *   - `idle|done|working` → the prompt goes now. Its pi takes it as a new turn (idle|done) or as
 *     steering (working — it is answered when the tool call in course ends; verified live: the
 *     steering REPLACES the instruction the turn was still holding).
 *   - `blocked`, or still launching → an error of this call, nothing typed (D27: «the sender decides»
 *     — retry later, or tell a human). The same when herdr answers `agent_blocked` / `agent_not_ready`
 *     because the state changed under the call: the message is NOT sent, and the error says so.
 *
 * NUT-191 (spec NUT-61): before any of that, one admission question — *may this caller reach this target?*
 * (src/session/admission.ts) — answered live from the session files under the cache root and the tree: admitted
 * when the receiver's record is in this session's file (it launched or opened it) or the receiver is seated in
 * this session's cwd; nobody else, and there is no `force`. A refusal is one line naming the legitimate path.
 *
 * NUT-190: an optional `requestId` (`<caller pane>:<slug>`, the caller generates it) makes the call idempotent: the caller pane's
 * delivery ledger (src/session/deliveries.ts) keeps the last ids delivered; a repeated one is answered `duplicate` with the time of
 * the first delivery, nothing typed, and a gone target `not_found`. Without one nothing changes.
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { admitOrThrow } from "../session/admission.ts";
import { deliveriesFor, type Deliveries } from "../session/deliveries.ts";
import { duplicateText, parseRequestId, requestKey, type Delivery } from "./request.ts";
import { describeState, resolveReceiver, type Receiver } from "./receiver.ts";
import { messageFrame, orchestratorIdentity } from "./identity.ts";

/** herdr's codes for "nothing was typed": the receiver stopped taking prompts between the check and the prompt. */
const NOT_FREE = new Set(["agent_blocked", "agent_not_ready"]);

export interface SendArgs {
	to?: string;
	text?: string;
	/** NUT-190: makes the call idempotent for this caller pane (see the module's doc). */
	requestId?: string;
}

export interface SendEnv {
	/** This pi's environment: `HERDR_PANE_ID` is who sends. */
	env: Record<string, string | undefined>;
	/** NUT-191: this session's cwd — the admission's rule (2) compares it with the receiver's (default: the process cwd). */
	cwd?: string;
	/**
	 * NUT-191: the cache root the session files live under (`XDG_CACHE_HOME`, else `~/.cache`). Absent → no file is read: no record admits anybody — a
	 * launcher's records are then memory only (an unwritable cache) and do not admit it; only its `ownPanes` and the cwd rule do.
	 */
	cacheRoot?: string;
	/** NUT-191: the panes this session created that no file holds by design (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
	/** NUT-190: the caller pane's delivery ledger. Absent → this call is not idempotent (no `requestId` is honoured: refused). */
	deliveries?: Deliveries;
}

export interface SendResult {
	target: string;
	paneId: string;
	/** The framed text typed into the receiver's pane. */
	sent: string;
	/** What the model reads. */
	text: string;
	/** NUT-190: only with a `requestId`: `delivered` (typed now) or `duplicate` (typed once before; `text` says when). */
	delivery?: Delivery;
	/** NUT-190: with a `requestId`, the ISO time of the first delivery. */
	deliveredAt?: string;
}

export async function send(client: HerdrClient, args: SendArgs, env: SendEnv): Promise<SendResult> {
	// Spec §4: outside herdr every tool fails with `no herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_send to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_send to", "empty — pass an agent name or a pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_send text", "empty — pass the message");
	const requestId = parseRequestId(args.requestId, "herdr_send");
	if (requestId !== undefined && env.deliveries === undefined) throw HerdrToolsError.validation("herdr_send requestId", "not supported: this call has no delivery ledger");
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_send", env: env.env, requestId });
	// NUT-191: who may reach whom, asked before anything else — nothing typed, nothing asked of the receiver.
	admitOrThrow(env, receiver.agent, snapshot, what);
	// NUT-191: the admission refused a caller without a pane already — the identity here always has one.
	const sent = messageFrame(orchestratorIdentity(snapshot, env.env), args.text.trim());
	const identity = { target: receiver.target, paneId: receiver.agent.pane_id, sent };
	// NUT-190: a request already delivered is answered so, nothing typed a second time.
	const key = requestKey(requestId, receiver.target);
	let deliveredAt = key === undefined ? undefined : env.deliveries!.deliveredAt(key);
	if (deliveredAt !== undefined) return { ...identity, delivery: "duplicate", deliveredAt, text: duplicateText(receiver, deliveredAt) };
	const state = await client.getAgent(receiver.target);
	if (!promptable(state)) throw notFree({ what, receiver, state: state.agent_status, detail: whyDetail(state) });
	if (key !== undefined) deliveredAt = env.deliveries!.record(key);
	try {
		await client.promptAgent({ target: receiver.target, text: sent });
	} catch (err) {
		if (key !== undefined) env.deliveries!.release(key);
		// The state changed between `agent.get` and the prompt: nothing was typed, and the error says why.
		if (err instanceof HerdrMethodError && NOT_FREE.has(err.code)) {
			const now = await client.getAgent(receiver.target);
			throw notFree({ what, receiver, state: now.agent_status, detail: whyDetail(state, err.code) });
		}
		throw err;
	}
	return { ...identity, text: deliveredText(receiver, state.agent_status), ...(key === undefined ? {} : { delivery: "delivered" as const, deliveredAt }) };
}

/** D27: a receiver that cannot take the prompt is an error of the call — the sender decides what to do. */
function notFree({ what, receiver, state, detail }: { what: string; receiver: Receiver; state: AgentStatus; detail: string }): HerdrToolsError {
	return HerdrToolsError.validation(what, `${describeState(receiver, state)} — ${detail}; nothing typed (D27: no queue): retry later or tell a human`);
}

/** Why the receiver could not take the prompt: the verified state, or the code herdr answered when it changed under the call. */
function whyDetail(state: AgentInfo, code?: string): string {
	if (code) return `herdr typed nothing (${code})`;
	if (state.agent_status === "blocked") return "is blocked (waiting for a human's approval or input)";
	// The third of `promptable`'s three causes: still launching.
	return "is starting (does not take prompts yet)";
}

/** Whether `agent.prompt` would type now: an agent that is not blocked and finished launching. */
function promptable(agent: AgentInfo): boolean {
	return agent.agent_status !== "blocked" && agent.launch_pending !== true && agent.interactive_ready !== false;
}

function deliveredText(receiver: Receiver, state: AgentStatus): string {
	const how =
		state === "working"
			? "enters as steering: it processes it when the tool call in course ends, within that same turn (watch out, verified live: it replaces the instruction that turn was still holding)"
			: "it processes it as a new turn";
	return `Sent to ${describeState(receiver, state)}: delivered — ${how}.`;
}
