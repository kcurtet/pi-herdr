/**
 * `herdr_send({to, text, interrupt?})` (spec §4, §7, D9): leave a message to another agent, without
 * waiting for an answer. The bus is herdr. The receiver's state is VERIFIED (`agent.get`) before
 * anything is typed, and the form follows it:
 *
 *   - `idle|done|working` → the prompt goes now: `delivered`. Its pi takes it as a new turn (idle|done)
 *     or as steering (working — it is answered when the tool call in course ends; verified live: the
 *     steering REPLACES the instruction the turn was still holding).
 *   - `blocked` or still launching (`agent.prompt` would answer `agent_blocked` / `agent_not_ready`,
 *     sending nothing) → `queued`: a pi-monitor job waits for the receiver's first `working`, or its
 *     `idle|done`, and types the message then (steering, or a new turn). Its notice reports
 *     `DELIVERED`, `REJECTED agent_blocked` (it turned blocked again before the prompt: nothing typed,
 *     not re-queued — the orchestrator decides) or `GONE`.
 *   - `interrupt: true` on a receiver VERIFIED working → `interrupting`: a job puts the message in the
 *     receiver's EDITOR (`send-text`, no enter), sends `esc` (abort of the tool call in course), waits
 *     a grace and the settle, and sends `enter` to the receiver VERIFIED idle|done — with pi 1.12 the
 *     abort leaves the message in the editor unsent, so the enter makes it a new turn (ruling D-a).
 *     Its notice reports `INTERRUPTED`, `INTERRUPT_FAILED` (the step and whether the message is
 *     still in the editor) or `DELIVERED` when the receiver had already settled by the time the job
 *     ran (the job verifies the state again). An `esc` to an idle or blocked receiver is never sent: herdr takes it and
 *     the receiver's pi would clear its editor with it. Trade-off of the `enter`: text a human had
 *     typed in the receiver's editor goes with the message.
 *
 * Without pi-monitor (no `monitor` tool) the immediate form works as is; the other two answer one
 * line with the install line and the recipe (as herdr_delegate and herdr_watch do). On the interrupt
 * that line matters: the message went as steering and no `esc` follows (nothing is aborted, nothing
 * stays in the editor), so the recipe is only the continuation — `esc`, the grace, the wait, `enter` —
 * never the `send-text` again, which would deliver the message twice.
 */
import { type HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { INTERRUPT_GRACE_MS, interruptJob, queuedSendJob, type MailboxJob } from "../jobs/mailbox.ts";
import { MONITOR_INSTALL } from "../jobs/protocol.ts";
import type { MonitorSeam } from "./delegate.ts";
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
	/** pi-monitor through the harness: the queued and interrupt forms are its jobs. */
	seam: Pick<MonitorSeam, "hasMonitor" | "startJob">;
	/** How the jobs reach herdr (`HERDR_BIN_PATH`); a bare `herdr` from PATH otherwise. */
	herdrBin?: string;
}

export interface SendResult {
	outcome: "delivered" | "queued" | "interrupting" | "not-queued";
	target: string;
	paneId: string;
	/** What the model reads: the outcome, then its notes. */
	text: string;
	/** The framed text typed (or handed to a job to type) into the receiver's pane. */
	sent: string;
	/** The job's pi-monitor id (`queued`, `interrupting`). */
	taskId?: string;
}

/** What the helpers share: herdr, the job seam, and the call's name for its errors. */
interface Ctx {
	client: HerdrClient;
	seam: SendEnv["seam"];
	herdrBin: string | undefined;
	what: string;
}

/** The message on its way: the receiver (its pane is herdr's target for the jobs, its label names it in the protocol lines) and the framed text. */
interface Message {
	receiver: Receiver;
	text: string;
}

const targetOf = (message: Message): string => message.receiver.target;
const paneOf = (message: Message): string => message.receiver.agent.pane_id;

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
	const message: Message = {
		receiver,
		text: messageFrame(senderOf(snapshot, env.env, what), args.text.trim()),
	};
	const ctx: Ctx = { client, seam: env.seam, herdrBin: env.herdrBin, what };
	const state = await client.getAgent(targetOf(message));
	if (!promptable(state)) return queue(ctx, message, { state: state.agent_status, detail: whyDetail(state.agent_status === "blocked" ? "blocked" : "arrancando") });
	// The interrupt job types the message itself (in the editor, no enter): nothing is prompted before it.
	if (args.interrupt === true && state.agent_status === "working" && ctx.seam.hasMonitor) return interrupt(ctx, message);
	try {
		await client.promptAgent({ target: targetOf(message), text: message.text });
	} catch (err) {
		// The state changed between `agent.get` and the prompt (it got blocked, or it is launching): the message is not lost.
		if (err instanceof HerdrMethodError && NOT_FREE.has(err.code)) return queue(ctx, message, { state: state.agent_status, detail: whyDetail(err.code) });
		throw err;
	}
	if (args.interrupt === true) return interruptNotes(ctx, message, state.agent_status);
	return { ...result(message), outcome: "delivered", text: deliveredText(receiver, state.agent_status) };
}

/**
 * `interrupt: true` without the job: a receiver that is not working got the message as any other (no `esc` ever:
 * it would only clear its editor); a working one WITHOUT pi-monitor got it as steering and no `esc` follows, so
 * nothing is aborted — the ⚠ line says so and gives only the continuation (the text is already in).
 */
function interruptNotes(ctx: Ctx, message: Message, state: AgentStatus): SendResult {
	if (state !== "working") return { ...result(message), outcome: "delivered", text: [note(deliveredText(message.receiver, state)), noEscNote(message.receiver.label, state)].map(render).join(" ") };
	const pane = paneOf(message);
	const recipe = `herdr pane send-keys ${pane} esc && sleep ${INTERRUPT_GRACE_MS / 1000} && herdr agent wait ${pane} --until idle --until done && herdr pane send-keys ${pane} enter`;
	const warn = `interrupt sin job: el mensaje entró como steering y no se aborta nada — sin pi-monitor nadie envía el esc, así que nada queda en su editor; para interrumpir a mano el texto ya está en su turno, va solo el resto. ${missingMonitor(recipe)}`;
	return { ...result(message), outcome: "delivered", text: [note(deliveredText(message.receiver, state)), warnNote(warn)].map(render).join(" ") };
}

/** Why the receiver could not take the prompt: `blocked` | `arrancando` (the verified state) or the code herdr answered when it changed under the call. */
function whyDetail(why: string): string {
	return why === "blocked" ? "está blocked (espera aprobación o input de un humano)" : why === "arrancando" ? "está arrancando (aún no acepta prompts)" : `herdr no tecleó nada (${why})`;
}

/** A receiver that cannot take the prompt now: a job waits for it (without pi-monitor, nothing is typed and the recipe says how). */
async function queue(ctx: Ctx, message: Message, why: { state: AgentStatus; detail: string }): Promise<SendResult> {
	const { receiver } = message;
	const job = queuedSendJob({ paneId: paneOf(message), label: receiver.label, text: message.text, herdrBin: ctx.herdrBin });
	if (!ctx.seam.hasMonitor) {
		const pane = paneOf(message);
		const recipe = `herdr agent wait ${pane} --until working --until idle --until done && herdr agent prompt ${pane} <texto>`;
		return { ...result(message), outcome: "not-queued", text: `Enviado a ${describeState(receiver, why.state)}: NO en cola — ${why.detail}. ${missingMonitor(recipe)}` };
	}
	const taskId = await startJob(ctx, job);
	return {
		...result(message),
		outcome: "queued",
		taskId,
		text: `Enviado a ${describeState(receiver, why.state)}: en cola — ${why.detail}; el job ${taskId} lo entrega en cuanto pase a working (steering) o idle|done (turno nuevo); su aviso dirá DELIVERED, REJECTED agent_blocked (se puso blocked antes: nada tecleado, no se reencola) o GONE.`,
	};
}

/**
 * `interrupt: true` on a receiver VERIFIED working (the caller's condition), with pi-monitor: the job does it all
 * (the message in its editor, `esc`, the grace, the `enter` after the settle) and nothing was prompted. A receiver
 * that is not working, or a working one without pi-monitor, takes the prompt and `interruptNotes` instead.
 */
async function interrupt(ctx: Ctx, message: Message): Promise<SendResult> {
	const { receiver } = message;
	const job = interruptJob({ paneId: paneOf(message), label: receiver.label, text: message.text, herdrBin: ctx.herdrBin });
	const taskId = await startJob(ctx, job);
	return {
		...result(message),
		outcome: "interrupting",
		taskId,
		text: `Enviado a ${describeState(receiver, "working")}: interrupt en curso (job ${taskId}) — el mensaje va a su editor, el esc aborta la tool call en curso, ${INTERRUPT_GRACE_MS / 1000} s de gracia, espera su settle y le envía un enter: lo procesa como turno nuevo (su aviso dirá INTERRUPTED, o INTERRUPT_FAILED con el paso y si el mensaje sigue en su editor, o DELIVERED si el receptor ya había asentado cuando arrancó el job: lo verifica de nuevo).`,
	};
}

/** The job started through pi-monitor: its task id; a job that does not start is an error of this call. */
async function startJob(ctx: Ctx, job: MailboxJob): Promise<string> {
	const started = await ctx.seam.startJob(job.monitorArgs);
	if (!started.isError && started.taskId) return started.taskId;
	// A refusal carries its text (or nothing, and it is said); a success text without a task id is pi-monitor not starting it either — nothing to stop later.
	const reason = started.isError ? started.text.trim() || "pi-monitor devolvió isError sin texto" : "pi-monitor no devolvió taskId";
	throw HerdrToolsError.validation(ctx.what, `el job de herdr_send no arrancó: ${reason}`);
}

/** The line when pi-monitor is not loaded (R5, as herdr_delegate and herdr_watch): the install line and the recipe; nothing is started. */
function missingMonitor(recipe: string): string {
	return `pi-monitor no está cargado en este pi (no hay tool \`monitor\`). Instálalo con \`${MONITOR_INSTALL}\` y reinicia pi (o /reload), y vuelve a llamar a herdr_send. Receta sin pi-monitor (README, herdr_send): ${recipe}.`;
}

function render(n: Note): string {
	return n.warn ? `⚠ ${n.text}` : n.text;
}

function result(message: Message): Pick<SendResult, "target" | "paneId" | "sent"> {
	return { target: targetOf(message), paneId: paneOf(message), sent: message.text };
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

/** Why no `esc` went to that receiver: it is not working, and an esc would only clear its editor. */
function noEscNote(label: string, state: AgentStatus): Note {
	return note(`interrupt ignorado: ${label} está ${state}, no working — a un receptor idle/done/blocked nunca se le envía esc (herdr lo acepta igual y su pi borraría el editor).`);
}
