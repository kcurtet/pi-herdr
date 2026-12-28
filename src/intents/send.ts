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
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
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
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_send to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_send to", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_send text", "vacío — pasa el mensaje");
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_send", env: env.env });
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
	return HerdrToolsError.validation(what, `${describeState(receiver, state)} — ${detail}; nada tecleado (D27: no hay cola): reinténtalo más tarde o avisa a un humano`);
}

/** Why the receiver could not take the prompt: the verified state, or the code herdr answered when it changed under the call. */
function whyDetail(state: AgentInfo, code?: string): string {
	if (code) return `herdr no tecleó nada (${code})`;
	if (state.agent_status === "blocked") return "está blocked (espera aprobación o input de un humano)";
	// The third of `promptable`'s three causes: still launching.
	return "está arrancando (aún no acepta prompts)";
}

/** The sender: this pi's identity; without a pane there is nobody to answer to. */
export function senderOf(snapshot: Parameters<typeof orchestratorIdentity>[0], env: Record<string, string | undefined>, what: string): Identity {
	const identity = orchestratorIdentity(snapshot, env);
	if (!identity.paneId) throw HerdrToolsError.validation(what, "HERDR_PANE_ID ausente — este pi no sabe desde qué panel habla; no se puede firmar el mensaje");
	return identity;
}

/** Whether `agent.prompt` would type now: an agent that is not blocked and finished launching. */
function promptable(agent: AgentInfo): boolean {
	return agent.agent_status !== "blocked" && agent.launch_pending !== true && agent.interactive_ready !== false;
}

function deliveredText(receiver: Receiver, state: AgentStatus): string {
	const how =
		state === "working"
			? "entra como steering: lo procesa cuando termine la tool call en curso, dentro de ese mismo turno (ojo, verificado en vivo: sustituye la consigna que ese turno aún tenía pendiente)"
			: "lo procesa como turno nuevo";
	return `Enviado a ${describeState(receiver, state)}: entregado — ${how}.`;
}
