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
import { readWithWorkingFallback, type HerdrReadClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrScreenUnreadableError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import { looksLikePaneId } from "../herdr-types.ts";
import { barePaneIds, describeAgents, parseLines, parseSource, WORKING_MARKER } from "./format.ts";
import { READ_DEFAULT_LINES, lastCleanLines, rawWindowFor } from "../readclean.ts";

export interface ReadArgs {
	target?: string;
	lines?: number;
	source?: string;
}

const NOT_FOUND = new Set(["agent_not_found", "pane_not_found"]);

export async function readAgentOutput(client: HerdrReadClient, args: ReadArgs): Promise<string> {
	const target = (args.target ?? "").trim();
	if (!target) throw HerdrToolsError.validation("herdr_read target", "vacío — pasa un nombre de agente o un pane_id (w1:p2)");
	const lines = parseLines(args.lines, READ_DEFAULT_LINES, "herdr_read lines");
	const source = parseSource(args.source, "herdr_read source");
	const byPaneId = looksLikePaneId(target);
	if (lines === 0) return "";
	const rawLines = rawWindowFor(lines);
	const what = `herdr_read target "${target}"`;
	try {
		const output = await readWithWorkingFallback(
			client,
			byPaneId ? { rawLines, paneId: target } : { rawLines, locatePane: () => paneIdOf(client, target) },
			() => (byPaneId ? client.readPane(target, { rawLines, source }) : client.readAgent(target, { rawLines, source })),
		);
		return renderCleanRead(lastCleanLines(output.text, lines), output.kind === "visible");
	} catch (err) {
		if (err instanceof HerdrMethodError && NOT_FOUND.has(err.code)) throw await notFound(client, what);
		if (err instanceof HerdrScreenUnreadableError) {
			throw HerdrToolsError.validation(what, `${withoutPrefix(err)}. Reintenta cuando esté idle o usa herdr_read({target: "${target}", source: "visible"}).`);
		}
		throw err;
	}
}

/** `herdr_read`, `herdr_ask` (#40) and the settle output render a clean read the same way: the marker while the agent works, a placeholder when nothing was captured. */
export function renderCleanRead(kept: string[], working: boolean): string {
	const head = working ? [WORKING_MARKER] : [];
	if (kept.length === 0) return [...head, "(sin salida capturada)"].join("\n");
	return [...head, ...kept].join("\n");
}

/** Pane of a named agent; unknown names get the listing instead of a confusing not-idle error. */
async function paneIdOf(client: HerdrReadClient, name: string): Promise<string> {
	const agent = (await client.snapshot()).agents.find((a) => a.name === name);
	if (!agent) throw await notFound(client, `herdr_read target "${name}"`);
	return agent.pane_id;
}

/** Lists what IS available so the model can retry with a valid target. */
async function notFound(client: HerdrReadClient, what: string): Promise<HerdrToolsError> {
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
