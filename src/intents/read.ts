/**
 * `herdr_read` — clean output of one agent (by name) or pane (by pane_id).
 *
 * target = agent name → `agent.read {target, source, lines}`
 * target = pane_id    → `pane.read    {pane_id, source, lines}`
 * `source` is valid for both (default recent_unwrapped). Always through
 * `cleanAgentRead`; the result is the last `lines` clean lines.
 *
 * A working agent's history beyond its visible area is refused by herdr
 * (`agent_not_idle`): then its visible screen is read instead, behind one marker
 * line, so the model knows what it is looking at.
 */
import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError } from "../errors.ts";
import { looksLikePaneId } from "../herdr-types.ts";
import {
	barePaneIds,
	describeAgents,
	lastCleanLines,
	parseLines,
	parseSource,
	rawWindowFor,
	WORKING_MARKER,
	withoutPrefix,
} from "./format.ts";

export const READ_DEFAULT_LINES = 200;

export interface ReadArgs {
	target?: string;
	lines?: number;
	source?: string;
}

const NOT_FOUND = new Set(["agent_not_found", "pane_not_found"]);
const NOT_IDLE = "agent_not_idle";

export async function readAgentOutput(client: HerdrClient, args: ReadArgs): Promise<string> {
	const target = (args.target ?? "").trim();
	if (!target) throw HerdrToolsError.validation("herdr_read target", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	const lines = parseLines(args.lines, READ_DEFAULT_LINES, "herdr_read lines");
	const source = parseSource(args.source, "herdr_read source");
	const byPaneId = looksLikePaneId(target);
	const rawLines = rawWindowFor(lines);
	try {
		const read = byPaneId ? await client.readPane(target, { rawLines, source }) : await client.readAgent(target, { rawLines, source });
		return render(lastCleanLines(read.text, lines), false);
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) {
			throw await notFound(client, `herdr_read target "${target}"`);
		}
		if (err instanceof HerdrMethodError && err.code === NOT_IDLE) {
			return readVisibleScreen(client, target, byPaneId ? target : await paneIdOf(client, target), rawLines, lines);
		}
		throw err;
	}
}

function render(kept: string[], working: boolean): string {
	const head = working ? [WORKING_MARKER] : [];
	if (kept.length === 0) return [...head, "(sin salida capturada)"].join("\n");
	return [...head, ...kept].join("\n");
}

/** Pane of a named agent (it exists: herdr just told us it is working). */
async function paneIdOf(client: HerdrClient, name: string): Promise<string> {
	const snapshot = await client.snapshot();
	const agent = snapshot.agents.find((a) => a.name === name);
	if (!agent) throw HerdrToolsError.validation(`herdr_read target "${name}"`, `no existe; agentes: ${describeAgents(snapshot.agents)}`);
	return agent.pane_id;
}

async function readVisibleScreen(client: HerdrClient, target: string, paneId: string, rawLines: number, lines: number): Promise<string> {
	let text: string;
	try {
		text = (await client.readPane(paneId, { rawLines, source: "visible" })).text;
	} catch (err) {
		if (err instanceof HerdrUnavailableError) throw err;
		// Our own wording: herdr's not-idle hint speaks in CLI flags, the model uses tools.
		throw HerdrToolsError.validation(
			`herdr_read target "${target}"`,
			`el agente está working y su pantalla no se pudo leer: ${withoutPrefix(err)}. Reintenta cuando esté idle o usa herdr_read({target: "${target}", source: "visible"}).`,
		);
	}
	return render(lastCleanLines(text, lines), true);
}

/** Lists what IS available so the model can retry with a valid target. */
async function notFound(client: HerdrClient, what: string): Promise<HerdrToolsError> {
	let listing: string;
	try {
		const snapshot = await client.snapshot();
		const bare = barePaneIds(snapshot);
		listing = `agentes: ${describeAgents(snapshot.agents)}; paneles sin agente: ${bare.length > 0 ? bare.join(", ") : "(ninguno)"}`;
	} catch (err) {
		listing = `no se pudo listar los disponibles: ${withoutPrefix(err)}`;
	}
	return HerdrToolsError.validation(what, `no existe; ${listing}`);
}
