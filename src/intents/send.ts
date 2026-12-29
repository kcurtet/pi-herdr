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
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { mayReach, readSessionRecords } from "../session/admission.ts";
import { describeState, resolveReceiver, type Receiver } from "./receiver.ts";
import { messageFrame, orchestratorIdentity, type Identity } from "./identity.ts";

/** herdr's codes for "nothing was typed": the receiver stopped taking prompts between the check and the prompt. */
const NOT_FREE = new Set(["agent_blocked", "agent_not_ready"]);

export interface SendArgs {
	to?: string;
	text?: string;
}

export interface SendEnv {
	/** This pi's environment: `HERDR_PANE_ID` is who sends. */
	env: Record<string, string | undefined>;
	/** NUT-191: this session's cwd — the admission's rule (2) compares it with the receiver's (default: the process cwd). */
	cwd?: string;
	/** NUT-191: the cache root the session files live under (`XDG_CACHE_HOME`, else `~/.cache`); absent → no record admits anybody, only the cwd rule does. */
	cacheRoot?: string;
	/** NUT-191: the panes this session created that no file holds (its run panes, memory only): its own, by rule (1). */
	ownPanes?: readonly string[];
}

export interface SendResult {
	target: string;
	paneId: string;
	/** The framed text typed into the receiver's pane. */
	sent: string;
	/** What the model reads. */
	text: string;
}

export async function send(client: HerdrClient, args: SendArgs, env: SendEnv): Promise<SendResult> {
	// Spec §4: outside herdr every tool fails with `no herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_send to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_send to", "empty — pass an agent name or a pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_send text", "empty — pass the message");
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_send", env: env.env });
	// NUT-191: who may reach whom, asked before anything else — nothing typed, nothing asked of the receiver.
	const admission = mayReach({ paneId: (env.env.HERDR_PANE_ID ?? "").trim(), cwd: env.cwd ?? process.cwd(), ownPanes: env.ownPanes }, receiver.agent, readSessionRecords(env.cacheRoot), snapshot);
	if (!admission.admitted) throw HerdrToolsError.validation(what, admission.refusal);
	const sent = messageFrame(senderOf(snapshot, env.env, what), args.text.trim());
	const identity = { target: receiver.target, paneId: receiver.agent.pane_id, sent };
	const state = await client.getAgent(receiver.target);
	if (!promptable(state)) throw notFree({ what, receiver, state: state.agent_status, detail: whyDetail(state) });
	try {
		await client.promptAgent({ target: receiver.target, text: sent });
	} catch (err) {
		// The state changed between `agent.get` and the prompt: nothing was typed, and the error says why.
		if (err instanceof HerdrMethodError && NOT_FREE.has(err.code)) {
			const now = await client.getAgent(receiver.target);
			throw notFree({ what, receiver, state: now.agent_status, detail: whyDetail(state, err.code) });
		}
		throw err;
	}
	return { ...identity, text: deliveredText(receiver, state.agent_status) };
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

/** The sender: this pi's identity; without a pane there is nobody to answer to. */
export function senderOf(snapshot: Parameters<typeof orchestratorIdentity>[0], env: Record<string, string | undefined>, what: string): Identity {
	const identity = orchestratorIdentity(snapshot, env);
	if (!identity.paneId) throw HerdrToolsError.validation(what, "HERDR_PANE_ID absent — this pi does not know which pane it speaks from; the message cannot be signed");
	return identity;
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
