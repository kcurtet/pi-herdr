/**
 * `herdr_send({to, text, interrupt?})` (spec §4, §7): leave a message to another
 * agent, without waiting for an answer. The bus is herdr: `agent.prompt` types the
 * framed text into the receiver's pane; its pi takes it as a new turn (idle|done)
 * or as steering (working — it is answered when the tool call in course ends; verified
 * live: the steering REPLACES the instruction the turn was still holding).
 *
 * The receiver's state is VERIFIED (`agent.get`) before anything is typed:
 *   - `idle|done|working` → the prompt goes now: `delivered`;
 *   - `blocked` or still launching (`agent.prompt` would answer `agent_blocked` /
 *     `agent_not_ready`, sending nothing) → the message waits in the queue the
 *     lifecycle keeps per receiver: `queued`, delivered on its next `idle|working|done`.
 *
 * `interrupt: true` only acts on a receiver VERIFIED working: the prompt first (it
 * stays inside), then `esc` (abort of the tool call in course) and a grace period
 * in the lifecycle. With pi 1.12 the abort settles the turn and leaves the
 * message in the receiver's EDITOR, unsent (verified live); when the grace sees
 * that settle, the lifecycle sends an `enter` to the receiver — VERIFIED idle|done
 * — so the message is processed as a NEW turn (ruling D-a; its settle arrives
 * like any other). A receiver that is blocked, or an `enter` herdr refuses, gets
 * the honest `interrupted` instead. An `esc` to an idle or blocked receiver is
 * never sent: herdr would take it (it answers `ok` to any key) and the receiver's
 * pi would clear its editor with it. Trade-off of the `enter`: text a human had
 * typed in the receiver's editor goes with the message.
 *
 * A receiver nobody watches gets no event: the answer says so — and its queue is
 * flushed by the next `herdr_send` / `herdr_ask` that finds it free.
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { INTERRUPT_GRACE_MS, type DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import { describeState, resolveReceiver, type Receiver } from "./receiver.ts";
import { messageFrame, orchestratorIdentity, type Identity } from "./identity.ts";

/** herdr's codes for "nothing was typed": the message is queued, not lost. */
const NOT_FREE = new Set(["agent_blocked", "agent_not_ready"]);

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
	/** What the model reads: the outcome, then its notes. */
	text: string;
	/** The framed text typed (or queued) into the receiver's pane. */
	sent: string;
}

/** A remark appended to the answer: `warn` marks the ones the model must not skip. */
interface Note {
	warn: boolean;
	text: string;
}

const note = (text: string): Note => ({ warn: false, text });
const warnNote = (text: string): Note => ({ warn: true, text });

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
	const receiver = resolveReceiver(snapshot, { to, tool: "herdr_send", env: env.env });
	const text = messageFrame(senderOf(snapshot, env.env, what), args.text.trim());
	const { paneId, target, label } = { paneId: receiver.agent.pane_id, target: receiver.target, label: receiver.label };
	const base = { target, paneId, sent: text };
	const watched = () => env.lifecycle.isWatched(paneId);
	const state = await client.getAgent(target);
	const queueIt = (why: string): SendResult => {
		env.lifecycle.queue({ message: { paneId, target, label, text, reason: why }, status: state.agent_status });
		const ignored: Note[] = args.interrupt === true ? [noEscNote(label, state.agent_status)] : [];
		return {
			...base,
			outcome: "queued",
			text: [
				note(queuedText(receiver, state.agent_status, why)),
				...ignored,
				...(watched() ? [] : [warnNote(`${label} no está vigilado por esta sesión: no recibirás evento; la cola se entrega en la próxima llamada a herdr_send/herdr_ask que lo encuentre libre (herdr_watch para que se entregue en el acto)`)]),
			].map(render).join(" "),
		};
	};
	if (!promptable(state)) return queueIt(state.agent_status === "blocked" ? "blocked" : "arrancando");
	// What waited for this receiver goes first, in order: it is free now (a receiver nobody watches gets its queue here).
	await env.lifecycle.deliverQueued(paneId);
	try {
		await client.promptAgent({ target, text });
	} catch (err) {
		// The state changed between `agent.get` and the prompt (it got blocked, or it is launching): the message is not lost.
		if (err instanceof HerdrMethodError && NOT_FREE.has(err.code)) return queueIt(err.code);
		throw err;
	}
	const notes: Note[] = [];
	if (!watched() && (state.agent_status !== "working" || args.interrupt !== true)) notes.push(warnNote(`${label} no está vigilado por esta sesión: no recibirás eventos de él (herdr_watch para recibir su settled/blocked).`));
	if (args.interrupt === true) notes.push(...(await interrupt(client, env, { paneId, target, label, state: state.agent_status, watched: watched() })));
	return { ...base, outcome: "delivered", text: [note(deliveredText(receiver, state.agent_status)), ...notes].map(render).join(" ") };
}

function render(n: Note): string {
	return n.warn ? `⚠ ${n.text}` : n.text;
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

/** `why` = `blocked` | `arrancando` (the verified state) or the code herdr answered when it changed under the call. */
function queuedText(receiver: Receiver, state: AgentStatus, why: string): string {
	const detail =
		why === "blocked" ? "está blocked (espera aprobación o input de un humano)" : why === "arrancando" ? "está arrancando (aún no acepta prompts)" : `herdr no tecleó nada (${why})`;
	return `Enviado a ${describeState(receiver, state)}: en cola — ${detail}; se entrega en cuanto pase a idle|working|done.`;
}

/**
 * `interrupt: true`: only a receiver VERIFIED working gets the `esc` — after the prompt, which stays
 * inside. The esc failing does not undo the prompt (said); a receiver that is not working gets no esc
 * at all (said too).
 */
/** Why no `esc` went to that receiver: it is not working, and an esc would only clear its editor. */
function noEscNote(label: string, state: AgentStatus): Note {
	return note(`interrupt ignorado: ${label} está ${state}, no working — a un receptor idle/done/blocked nunca se le envía esc (herdr lo acepta igual y su pi borraría el editor).`);
}

async function interrupt(client: HerdrClient, env: SendEnv, ctx: { paneId: string; target: string; label: string; state: AgentStatus; watched: boolean }): Promise<Note[]> {
	const { paneId, target, label, state } = ctx;
	if (state !== "working") return [noEscNote(label, state)];
	try {
		await client.sendAgentKeys(target, ["esc"]);
	} catch (err) {
		return [warnNote(`el esc NO se envió (${withoutPrefix(err)}): el mensaje sí quedó dentro, como steering — no hay gracia armada.`)];
	}
	if (ctx.watched && env.lifecycle.armInterrupt(paneId)) {
		return [note(`esc enviado: aborta la tool call en curso; si en ${INTERRUPT_GRACE_MS / 1000} s no retoma la ronda encolada, el mensaje queda en su editor y se le envía un enter para que lo procese como turno nuevo (recibirás su settled); si está blocked, recibirás \`interrupted\`.`)];
	}
	return [warnNote(`esc enviado: aborta la tool call en curso, pero ${label} no está vigilado por esta sesión: no recibirás \`interrupted\` — compruébalo con herdr_read.`)];
}
