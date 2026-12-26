/**
 * Text of the notifications the orchestrator receives (spec §6.3). Spanish, one
 * bracketed subject line, then the payload. Built here so the wording is one
 * place and the lifecycle only decides.
 */
import type { AgentStatus } from "../herdr-types.ts";

export const NO_OUTPUT = "(sin captura de salida — léelo con herdr_read si sigue vivo)";

export const KEEP_OPEN_NOTE = "(keepOpen: el pane queda abierto — ciérralo con herdr_close; herdr_send llega en #40)";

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

export function goneNotice(name: string, reason: string): string {
	return `[${name}] gone — ${reason}. El despacho queda cerrado.`;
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
