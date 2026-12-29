/**
 * Who this pi is inside herdr (spec §5.5, §7): the agent of `HERDR_PANE_ID` in the
 * snapshot. Everything that names the sender — the frame of a message or a question,
 * the trailer of a dispatch — is built from it, so the receiver always sees WHO is
 * talking and HOW to answer (`to` accepts a name or a pane_id).
 *
 * An unnamed orchestrator (or one whose pane is not in the snapshot) is addressed by
 * its pane_id: the frame then does not repeat it, the trailer names it `pane <id>`.
 */
import type { SessionSnapshot } from "../herdr-types.ts";

export interface Identity {
	/** This pi's pane (`HERDR_PANE_ID`); "" when the variable is absent (not under herdr). */
	paneId: string;
	/** Its agent's name in herdr, when it has one. */
	name: string | undefined;
}

/** This pi as herdr sees it right now. Never throws: an absent `HERDR_PANE_ID` yields an identity without a pane. */
export function orchestratorIdentity(snapshot: SessionSnapshot, env: Record<string, string | undefined>): Identity {
	const paneId = (env.HERDR_PANE_ID ?? "").trim();
	return { paneId, name: (paneId ? snapshot.agents.find((a) => a.pane_id === paneId)?.name : undefined) ?? undefined };
}

/** How the trailer (§5.5) names it: the agent's name, or `pane <id>`. */
export function identityLabel(id: Identity): string {
	return id.name ?? `pane ${id.paneId}`;
}

/** What `to` accepts (§7: "receptor sin nombre: se addressing por pane_id"): the name, else the pane_id. */
export function identityAddress(id: Identity): string {
	return id.name ?? id.paneId;
}

/** `[Mensaje de <remitente> <pane>] <texto>`; the sender alone when it IS the pane. */
export function messageFrame(id: Identity, text: string): string {
	return `[Mensaje de ${sender(id)}] ${text}`;
}

export const QUESTION_FRAME_PREFIX = "[Pregunta de ";

/** `[Pregunta de <remitente> <pane> — responde brevemente ahora; tu respuesta se entrega a <remitente>] <texto>`. */
export function questionFrame(id: Identity, text: string): string {
	return `${QUESTION_FRAME_PREFIX}${sender(id)} — responde brevemente ahora; tu respuesta se entrega a ${identityAddress(id)}] ${text}`;
}

function sender(id: Identity): string {
	return id.name ? `${id.name} ${id.paneId}` : id.paneId;
}

/**
 * The trailer of a dispatched task (§5.5), verbatim: who orchestrates and how to
 * reach it without blocking a human.
 */
export function taskTrailer(id: Identity): string {
	const to = identityAddress(id);
	return `---\n[herdr] Orchestrator: ${identityLabel(id)}. To ask something without blocking a human: herdr_ask({to: "${to}"}). To report without waiting for an answer: herdr_send({to: "${to}"}).`;
}

/**
 * The same trailer for a launch (#56, D8): in English, the language of the v2 tools, and
 * closed by the one rule that keeps an answer short. Only for a child that carries the
 * extension — it names `herdr_ask` and `herdr_send`.
 */
export function launchTrailer(id: Identity): string {
	const to = identityAddress(id);
	return `---\n[herdr] Orchestrator: ${identityLabel(id)} — to ask, herdr_ask({ to: "${to}" }); to report without blocking, herdr_send({ to: "${to}" }). Answer briefly, only the answer.`;
}
