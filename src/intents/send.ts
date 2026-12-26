/**
 * `herdr_send({to, text, interrupt?})` (spec §4, §7): leave a message to another
 * agent, without waiting for an answer. The bus is herdr: `agent.prompt` types the
 * framed text into the receiver's pane; its pi takes it as a new turn (idle|done)
 * or as steering (working — it is answered when the tool call in course ends).
 *
 * The receiver's state is VERIFIED (`agent.get`) before anything is typed:
 *   - `idle|done|working` → the prompt goes now: `delivered`;
 *   - `blocked` or still launching (`agent.prompt` would answer `agent_blocked` /
 *     `agent_not_ready`, sending nothing) → the message waits in the queue the
 *     lifecycle keeps per receiver: `queued`, delivered on its next `idle|working`.
 *
 * `interrupt: true` only acts on a receiver VERIFIED working: the prompt first (it
 * stays inside), then `esc` (abort of the tool call in course) and a grace period
 * (lifecycle: `interrupted`). An `esc` to an idle or blocked receiver is never sent.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError } from "../errors.ts";
import type { AgentInfo } from "../herdr-types.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import { messageFrame, orchestratorIdentity, type Identity } from "./identity.ts";
import { describeState, resolveReceiver } from "./receiver.ts";

export interface SendArgs {
	to?: string;
	text?: string;
	interrupt?: boolean;
}

export interface SendEnv {
	/** This pi's environment: `HERDR_PANE_ID` is who sends. */
	env: Record<string, string | undefined>;
	lifecycle: DispatchLifecycle;
}

export interface SendResult {
	outcome: "delivered" | "queued";
	target: string;
	paneId: string;
	/** What the model reads. */
	text: string;
	/** The framed text typed (or queued) into the receiver's pane. */
	sent: string;
}

export async function send(client: HerdrClient, args: SendArgs, env: SendEnv): Promise<SendResult> {
	// Spec §4: outside herdr every tool fails with `sin herdr`, before any other validation.
	await client.ensureAvailable();
	const to = (args.to ?? "").trim();
	const what = `herdr_send to "${to}"`;
	if (!to) throw HerdrToolsError.validation("herdr_send to", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	if (typeof args.text !== "string" || args.text.trim() === "") throw HerdrToolsError.validation("herdr_send text", "vacío — pasa el mensaje");
	if (args.interrupt !== undefined && typeof args.interrupt !== "boolean") {
		throw HerdrToolsError.validation("herdr_send interrupt", `debe ser true o false (recibido ${JSON.stringify(args.interrupt)})`);
	}
	const snapshot = await client.snapshot();
	const receiver = resolveReceiver(snapshot, to, "herdr_send", env.env);
	const text = messageFrame(senderOf(snapshot, env.env, what), args.text.trim());
	const state = await client.getAgent(receiver.target);
	const base = { target: receiver.target, paneId: receiver.agent.pane_id, sent: text };
	if (!promptable(state)) return { ...base, outcome: "queued", text: "" };
	await client.promptAgent({ target: receiver.target, text });
	const how = state.agent_status === "working" ? "entra como steering: lo procesa cuando termine la tool call en curso, dentro de ese mismo turno" : "lo procesa como turno nuevo";
	return { ...base, outcome: "delivered", text: `Enviado a ${describeState(receiver, state.agent_status)}: entregado — ${how}.` };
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
