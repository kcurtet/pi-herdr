/**
 * Text of the notifications the orchestrator receives (spec §6.3). Spanish, one
 * bracketed subject line, then the payload. Built here so the wording is one
 * place and the lifecycle only decides.
 */
import type { AgentStatus } from "../herdr-types.ts";
import type { ReconcileReport } from "./lifecycle.ts";

export const NO_OUTPUT = "(sin captura de salida — léelo con herdr_read si sigue vivo)";

export const KEEP_OPEN_NOTE = "(keepOpen: el pane queda abierto — para otra ronda usa herdr_send y recibirás otro settled; ciérralo con herdr_close)";

/**
 * What the live probe of #40 showed (pi 1.12, herdr 0.9.5, 2/2): an `esc` that aborts the tool call in
 * course settles the turn and the message typed before it is left in the receiver's EDITOR, unsent.
 */
export const INTERRUPTED_NOTE = "Verificado en vivo: el mensaje encolado queda en el editor del receptor, sin enviar — un enter (herdr_keys) lo envía como turno nuevo, o edítalo en su pane.";

/**
 * `[name] interrupt: …` (#40, ruling D-a): the abort settled the turn and the lifecycle's automatic `enter` submitted
 * the queued message as a new turn — its settle arrives like any other.
 */
export function interruptResumedNotice(name: string): string {
	return `[${name}] interrupt: el abort asentó el turno y el mensaje encolado se envió como turno nuevo — recibirás su settled.`;
}

/** A watcher's (#40, ruling D-a): same story, the watch stays. */
export function watchInterruptResumedNotice(label: string): string {
	return `[${label}] interrupt: el abort asentó el turno y el mensaje encolado se envió como turno nuevo — recibirás su settled; sigue vigilado.`;
}

/** `[name] interrupted — …` (#40): the abort settled the turn without the queued message; the dispatch stays live. `why`: what follows "El enter automático no se envió" (ruling D-a: the receiver was not verifiably idle|done, or herdr refused the key). */
export function interruptedNotice(name: string, why: string): string {
	return `[${name}] interrupted — el abort asentó el turno sin retomar; el despacho sigue vivo. El enter automático no se envió${why}. ${INTERRUPTED_NOTE}`;
}

/** A watcher's `interrupted` (#40): same story, the watch stays. */
export function watchInterruptedNotice(label: string, why: string): string {
	return `[${label}] interrupted — el abort asentó el turno sin retomar; sigue vigilado. El enter automático no se envió${why}. ${INTERRUPTED_NOTE}`;
}

/** Turn-less (#40): what waited for the receiver was typed into its pane. `reasons`: why each message had to wait. */
export function queuedDeliveredNotice(label: string, reasons: readonly string[]): string {
	const why = [...new Set(reasons)].join(", ");
	const what = reasons.length === 1 ? "mensaje en cola entregado" : `${reasons.length} mensajes en cola entregados`;
	return `herdr-tools: [${label}] ${what} (esperaba: ${why})`;
}

/** #40: the receiver vanished with messages still waiting for it. */
export function droppedNotice(label: string, count: number, reason: string): string {
	return `[${label}] gone — ${count} ${count === 1 ? "mensaje" : "mensajes"} en cola sin entregar: descartados (${reason}).`;
}

/** A watcher's settle with `keep: true` (#35): nothing to close, but the model must know it keeps arriving. */
export const WATCH_KEEP_NOTE = "(keep: sigue vigilado — recibirás cada settle; herdr_unwatch para dejar de vigilar)";

const BLOCKED_WHY = "blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo.";

export function blockedNotice(name: string): string {
	return `[${name}] ${BLOCKED_WHY}`;
}

/** A watcher's `blocked` (#35): the same sentence plus the agent's last clean lines — the orchestrator did not give it a task, so its screen is what tells it what is being waited for. */
export function watchBlockedNotice(label: string, output: string): string {
	return `[${label}] ${BLOCKED_WHY}\n\n${output}`;
}

/** `[name] gone — reason` + notes (what became of its worktree, a cleanup that failed, …). */
export function goneNotice(name: string, reason: string, notes: readonly string[] = []): string {
	const lines = [`[${name}] gone — ${reason}. El despacho queda cerrado.`];
	for (const note of notes) lines.push("", note);
	return lines.join("\n");
}

/** A watcher's `gone` (#35): nothing of ours to close — only the watch ends. */
export function watchGoneNotice(label: string, reason: string): string {
	return `[${label}] gone — ${reason}. La vigilancia termina.`;
}

/** `[name] settled (idle|done)` + clean output + notes (keepOpen, failed close, …). */
export function settledNotice(name: string, state: AgentStatus, opts: { output: string; notes: string[] }): string {
	const lines = [`[${name}] settled (${state})`, "", opts.output];
	for (const note of opts.notes) lines.push("", note);
	return lines.join("\n");
}

/** Read error during a settle: never hides the settle, says what could not be read. */
export function unreadableOutput(reason: string): string {
	return `(sin captura de salida — no se pudo leer al agente: ${reason}; usa herdr_read si sigue vivo)`;
}

/**
 * The visible, turn-less summary of a session start that found live dispatches (spec §6.1).
 * Silent material: nothing to say. Says plainly what a resumed orchestrator must know —
 * which dispatches herdr no longer has, which ones settled while this session was not
 * running (they got their `settled` all the same), which ones are watched again and how they
 * are right now. Only an `idle` one gets a hint: it will not settle again until it works.
 */
export function resumedNotice(report: ReconcileReport): string | undefined {
	const sentences: string[] = [];
	if (report.absent.length > 0) {
		const closed = report.absent.map((r) => (r.notes.length > 0 ? `${r.agent} (${r.notes.join("; ")})` : r.agent));
		sentences.push(`despachos cerrados al arrancar porque su agente ya no está en herdr: ${closed.join(", ")}.`);
	}
	if (report.settled.length > 0) {
		sentences.push(`asentados al volver (ya habían terminado): ${report.settled.map((r) => `${r.agent} (${r.state})`).join(", ")}.`);
	}
	if (report.rewatched.length > 0) {
		sentences.push(`vigilancia re-armada para: ${report.rewatched.map((r) => `${r.agent} (${r.status})`).join(", ")}.`);
		const idle = report.rewatched.filter((r) => r.status === "idle").map((r) => r.agent);
		if (idle.length > 0) {
			const many = idle.length > 1;
			sentences.push(`${idle.join(", ")} ${many ? "están" : "está"} idle: no recibirás otro settled de ${many ? "ellos" : "él"} hasta que ${many ? "vuelvan" : "vuelva"} a trabajar.`);
		}
	}
	if (sentences.length === 0) return undefined;
	// ONE prefix for the whole notice, whatever it has to say (a sentence may start with an agent name: never capitalized).
	return `herdr-tools: ${sentences.join(" ")}`;
}
