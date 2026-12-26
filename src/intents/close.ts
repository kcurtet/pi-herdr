/**
 * `herdr_close` — close a dispatch of this session (spec §4): its topology is
 * closed and the record marked closed. Idempotent, one line per target, never
 * throws for one target's failure (the line says what happened). The generic
 * variant for panes this session did not dispatch arrives with #37.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError } from "../errors.ts";
import type { DispatchLifecycle } from "../lifecycle/lifecycle.ts";
import type { CloseOutcome, DispatchRegistry } from "../lifecycle/registry.ts";

export interface CloseArgs {
	targets?: string[];
}

/** What a close needs from the session: the herdr client, the lifecycle that owns the records, the registry. */
export interface CloseDeps {
	client: HerdrClient;
	lifecycle: DispatchLifecycle;
	registry: DispatchRegistry;
}

export function renderClose(outcome: CloseOutcome): string {
	switch (outcome.outcome) {
		case "closed":
			return `${outcome.name} cerrado (${outcome.topology} ${outcome.targetId})`;
		case "already-closed":
			return `${outcome.name} ya estaba cerrado`;
		case "close-failed":
			return `${outcome.name} NO cerrado — ${outcome.error}`;
		case "unknown":
			return `${outcome.name} no es un despacho de esta sesión (vivos: ${outcome.live.length > 0 ? outcome.live.join(", ") : "ninguno"})`;
	}
}

/** Names or pane_ids of this session's dispatches; a pane_id resolves to the agent name first. */
export function resolveTargets(registry: DispatchRegistry, raw: string[]): string[] {
	return raw.map((target) => registry.findByPane(target)?.agent ?? target);
}

export async function closeDispatches(deps: CloseDeps, args: CloseArgs): Promise<string> {
	const { client, lifecycle, registry } = deps;
	const raw = (args.targets ?? []).map((t) => t.trim()).filter((t) => t !== "");
	if (raw.length === 0) {
		throw HerdrToolsError.validation("herdr_close targets", "vacío — pasa el nombre de un agente despachado por esta sesión (o su pane_id)");
	}
	// Spec §4: every tool fails with `sin herdr` outside herdr, even when its answer would not need herdr.
	await client.ensureAvailable();
	const lines: string[] = [];
	for (const name of resolveTargets(registry, raw)) {
		lines.push(renderClose(await lifecycle.close(name)));
	}
	return lines.join("\n");
}
