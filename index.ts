/**
 * herdr-tools — pi extension to operate herdr over its unix socket (spec #32).
 *
 * This file is the ONLY place that imports pi. Everything it uses lives below
 * in `src/` (transport ← client ← intents) and is tested without pi.
 *
 * Tool contract for the model (§4): every tool returns text meant to be read
 * by the model and fails by throwing `Error` with the `herdr-tools:` prefix.
 * Outside herdr the tools are registered all the same and fail with a clear
 * `sin herdr (…)` error; `session_start` warns about it once.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createClient, type HerdrClient } from "./src/client/herdr.ts";
import { HerdrUnavailableError, withoutPrefix } from "./src/errors.ts";
import { READ_DEFAULT_LINES } from "./src/intents/read.ts";
import { readAgentOutput } from "./src/intents/read.ts";
import { STATUS_DEFAULT_LINES, STATUS_MAX_AGENT_READS, status } from "./src/intents/status.ts";

const StatusParams = Type.Object(
	{
		scope: Type.Optional(
			Type.String({
				description:
					"Recorta a una rama: workspace_id (w1), tab_id (w1:t2), pane_id (w1:p2) o nombre de agente. Omitido = todo. Con scope verás el detalle del elemento y sus últimas líneas.",
			}),
		),
		lines: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: `Últimas N líneas limpias por agente (default ${STATUS_DEFAULT_LINES}; 0 = solo el árbol, sin leer salidas).`,
			}),
		),
	},
	{ $id: "HerdrStatusParams" },
);

const ReadParams = Type.Object(
	{
		target: Type.String({ description: "Nombre de agente o pane_id (w1:p2), tal como salen en herdr_status." }),
		lines: Type.Optional(
			Type.Integer({ minimum: 0, description: `Últimas N líneas limpias (default ${READ_DEFAULT_LINES}; 0 = nada, sin petición).` }),
		),
		source: Type.Optional(
			Type.String({
				description: "Válido para nombres de agente y pane_ids (default recent_unwrapped; visible = pantalla visible). Valores: visible|recent|recent_unwrapped|detection.",
			}),
		),
	},
	{ $id: "HerdrReadParams" },
);

export interface HerdrToolsDeps {
	env: Record<string, string | undefined>;
}

/** Seam for tests: pi calls the default export with one argument. */
export type HerdrToolsInject = Partial<HerdrToolsDeps>;

export default function herdrToolsExtension(pi: ExtensionAPI, inject: HerdrToolsInject = {}) {
	const env = inject.env ?? process.env;
	const home = env.HOME;
	const client: HerdrClient = createClient({ env });

	// Outside herdr (or with a mismatched protocol): visible warning, no turn.
	// Any other failure is surfaced the same way: in pi 1.12.0 `runner.emit` captures a
	// throw from a handler and forwards it to `emitError` — not lost, but it never reaches
	// the user as a visible message.
	// Registered in an event handler — sendMessage is a stub until pi binds the core.
	pi.on("session_start", async () => {
		try {
			await client.ensureAvailable();
		} catch (err) {
			const unavailable = err instanceof HerdrUnavailableError;
			pi.sendMessage({
				customType: unavailable ? "herdr-tools-unavailable" : "herdr-tools-error",
				content: unavailable
					? `${err.message} — herdr_status y herdr_read devolverán este error.`
					: `herdr-tools: extensión con problemas al contactar herdr — ${withoutPrefix(err)}`,
				display: true,
			});
		}
	});

	pi.registerTool({
		name: "herdr_status",
		label: "Herdr Status",
		description:
			"Cómo van las cosas en herdr: árbol workspaces → tabs → paneles con sus agentes. " +
			"Por agente: `● nombre kind pane_id estado cwd \"título\"` y sus últimas líneas limpias (sin chrome del TUI); paneles sin agente como `○`. " +
			"Estados: idle | working | blocked (espera aprobación/input de un humano — nunca se resuelve solo) | done (terminado y aún no visto) | unknown. " +
			"Sin scope = todo; con scope (workspace_id / tab_id / pane_id / nombre) = solo esa rama con el detalle del agente. " +
			`lines = líneas por agente (default ${STATUS_DEFAULT_LINES}, 0 = ninguna). Lee como máximo ${STATUS_MAX_AGENT_READS} agentes por llamada: usa scope si hay más. ` +
			"Un agente working se lee por su pantalla visible, marcado con '(agente working — pantalla visible)'.",
		promptSnippet: "ver cómo van los agentes y paneles de herdr (árbol completo o una rama)",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: StatusParams,
		async execute(_id, params) {
			const text = await status(client, params, { home });
			return { content: [{ type: "text", text }], details: { scope: params.scope ?? null, lines: params.lines ?? STATUS_DEFAULT_LINES } };
		},
	});

	pi.registerTool({
		name: "herdr_read",
		label: "Herdr Read",
		description:
			"Salida limpia (recent-unwrapped) de un agente por nombre, o de un panel por pane_id (w1:p2). " +
			`Devuelve exactamente las últimas \`lines\` líneas limpias (default ${READ_DEFAULT_LINES}) — sin reglas, statusline ni spinners del TUI. ` +
			"Si el objetivo no existe, el error lista los agentes disponibles. " +
			"Fuera de herdr falla con `herdr-tools: sin herdr (…)`.",
		promptSnippet: "leer la salida limpia de un agente o panel de herdr",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: ReadParams,
		async execute(_id, params) {
			const text = await readAgentOutput(client, params);
			return { content: [{ type: "text", text }], details: { target: params.target, lines: params.lines ?? READ_DEFAULT_LINES } };
		},
	});
}
