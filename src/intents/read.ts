/**
 * `herdr_read` — clean output of one agent (by name) or pane (by pane_id).
 *
 * target = agent name → `agent.read` (always recent-unwrapped)
 * target = pane_id    → `pane.read` (source default recent_unwrapped)
 * Always through `cleanAgentRead`; the result is the last `lines` clean lines.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import { looksLikePaneId } from "../herdr-types.ts";
import { describeAgents, barePaneIds, lastCleanLines, parseLines, parseSource, rawWindowFor } from "./format.ts";

export const READ_DEFAULT_LINES = 200;

export interface ReadArgs {
	target?: string;
	lines?: number;
	source?: string;
}

const NOT_FOUND = new Set(["agent_not_found", "pane_not_found"]);

export async function readAgentOutput(client: HerdrClient, args: ReadArgs): Promise<string> {
	const target = (args.target ?? "").trim();
	if (!target) throw HerdrToolsError.validation("herdr_read target", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	const lines = parseLines(args.lines, READ_DEFAULT_LINES, "herdr_read lines");
	const source = parseSource(args.source, "herdr_read source");
	const byPaneId = looksLikePaneId(target);
	if (!byPaneId && source) {
		throw HerdrToolsError.validation("herdr_read source", "no aplica a un nombre de agente (agent.read siempre es recent_unwrapped)");
	}
	const rawLines = rawWindowFor(lines);
	try {
		const read = byPaneId ? await client.readPane(target, { rawLines, source }) : await client.readAgent(target, { rawLines });
		const kept = lastCleanLines(read.text, lines);
		return kept.length > 0 ? kept.join("\n") : "(sin salida capturada)";
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			throw await notFound(client, `herdr_read target "${target}"`);
		}
		throw err;
	}
}

/** Lists what IS available so the model can retry with a valid target. */
async function notFound(client: HerdrClient, what: string): Promise<HerdrToolsError> {
	let listing: string;
	try {
		const snapshot = await client.snapshot();
		const bare = barePaneIds(snapshot);
		listing = `agentes: ${describeAgents(snapshot.agents)}; paneles sin agente: ${bare.length > 0 ? bare.join(", ") : "(ninguno)"}`;
	} catch (err) {
		listing = `no se pudo listar los disponibles: ${(err as Error).message}`;
	}
	return HerdrToolsError.validation(what, `no existe; ${listing}`);
}
