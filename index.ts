/**
 * herdr-tools — pi extension to operate herdr over its unix socket (spec #32).
 *
 * This file is the ONLY place that imports pi. Everything it uses lives below
 * in `src/` (transport ← client ← state ← lifecycle/intents) and is tested
 * without pi.
 *
 * Tool contract for the model (§4): every tool returns text meant to be read
 * by the model and fails by throwing `Error` with the `herdr-tools:` prefix.
 * Outside herdr the tools are registered all the same and fail with a clear
 * `sin herdr (…)` error; `session_start` warns about it once.
 *
 * Spec §6.2: every successful tool call re-arms the event feed (`rearmFeed`),
 * so a feed that could not subscribe — or died — starts over with the next
 * tool that works.
 *
 * Lifecycle notifications (#34) are the ONLY messages with `triggerTurn: true`:
 * a dispatched agent's settle/blocked/gone must start a turn of an idle
 * orchestrator. Warnings never do.
 *
 * The dispatch registry travels inside the session (#36, spec §6.1): every
 * record is an `appendEntry` (`herdr-dispatch` / `herdr-dispatch-close`), never
 * sent to the LLM; `session_start` rebuilds it from the branch and reconciles
 * it with herdr before subscribing (`startSession`, src/lifecycle/start.ts).
 */
import { type ExtensionAPI, type ExtensionCommandContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createClient, type HerdrClient } from "./src/client/herdr.ts";
import {
	allConfigKeys,
	configCompletions,
	configPaths,
	configValueOptions,
	formatConfigStatus,
	formatValue,
	loadConfig,
	parseConfigKey,
	parseConfigValue,
	readRawConfig,
	saveConfig,
	withConfigValue,
	withoutConfigKey,
} from "./src/config.ts";
import type { EventTransport } from "./src/transport/events.ts";
import type { Transport } from "./src/transport/socket.ts";
import { withoutPrefix } from "./src/errors.ts";
import { closeDispatches, renderClose } from "./src/intents/close.ts";
import { dispatch, type DispatchResult } from "./src/intents/dispatch.ts";
import { readAgentOutput } from "./src/intents/read.ts";
import { READ_DEFAULT_LINES } from "./src/readclean.ts";
import { unwatch, watch } from "./src/intents/watch.ts";
import { STATUS_DEFAULT_LINES, STATUS_MAX_AGENT_READS, status } from "./src/intents/status.ts";
import { createLifecycle, type LifecycleNotification } from "./src/lifecycle/lifecycle.ts";
import { DISPATCH_CLOSE_TYPE, DISPATCH_RECORD_TYPE } from "./src/lifecycle/persist.ts";
import { DispatchRegistry } from "./src/lifecycle/registry.ts";
import { startSession } from "./src/lifecycle/start.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription } from "./src/state/feed.ts";
import { listExtensionNames, listSkillNames } from "./src/piargs.ts";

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

const DispatchParams = Type.Object(
	{
		task: Type.Optional(
			Type.String({
				description:
					"Texto del encargo. Excluyente con taskRef salvo que quieras ambas: entonces taskRef es el encargo y task son las «notas de esta vez» que se añaden al final.",
			}),
		),
		taskRef: Type.Optional(
			Type.String({
				description:
					"Path a un fichero de encargo reutilizable (~/… se expande; relativo a TU cwd). Su contenido ES el encargo; opcionalmente task añade notas. Excluyente con task.",
			}),
		),
		name: Type.Optional(
			Type.String({
				description:
					"Nombre del agente (^[a-z][a-z0-9_-]{0,31}$). Por defecto un slug de la task con sufijo anti-colisión (-2…-99). Si un nombre explícito colisiona con un agente vivo, error (te sugiere -2).",
			}),
		),
		cwd: Type.Optional(Type.String({ description: "Directorio de trabajo del agente (default: tu cwd)." })),
		topology: Type.Optional(
			Type.Union([Type.Literal("tab"), Type.Literal("pane"), Type.Literal("workspace")], {
				description:
					"Dónde vive: tab (default; tab nueva en la workspace de esta sesión) | pane (split a la derecha del panel de esta sesión) | workspace (workspace nueva con label = name).",
			}),
		),
		kind: Type.Optional(Type.String({ description: "Tipo de agente (default pi). Con kind ≠ pi, los flags de la CLI de pi son error." })),
		keepOpen: Type.Optional(
			Type.Boolean({
				description:
					"false (default): al asentar el agente se cierra su tab/pane/workspace y el despacho queda cerrado. true: el pane queda abierto para más rondas y se te notifica cada settle; ciérralo con herdr_close.",
			}),
		),
		skills: Type.Optional(
			Type.Union([Type.Boolean(), Type.Array(Type.String(), { minItems: 1 })], {
				description:
					"Solo kind pi. false (default): `--no-skills`. true: pi hereda sus skills nativamente. Lista de nombres o paths: solo esas (`--no-skills --skill …`), resueltas a paths ANTES de crear nada (un nombre inexistente es error).",
			}),
		),
		extensions: Type.Optional(
			Type.Union([Type.Boolean(), Type.Array(Type.String(), { minItems: 1 })], {
				description:
					"Solo kind pi. false (default): `--no-extensions`. true: pi hereda sus extensiones. Lista de nombres, `owner/repo` o paths: solo esas. Con false o lista siempre se inyectan la integración de estado de herdr y esta misma extensión: el hijo puede usar las tools herdr.",
			}),
		),
		contextFiles: Type.Optional(
			Type.Boolean({
				description: "Solo kind pi. false (default): `--no-context-files` (el encargo lleva el contexto). true: pi descubre AGENTS.md/CLAUDE.md nativamente.",
			}),
		),
		appendSystemPrompt: Type.Optional(
			Type.String({ description: "Solo kind pi. Texto o path que pi añade al system prompt del agente (`--append-system-prompt`; si el path existe, su contenido)." }),
		),
		tier: Type.Optional(
			Type.Union([Type.Literal("frontier"), Type.Literal("standard"), Type.Literal("fast")], {
				description:
					"Solo kind pi. Nivel del agente: frontier = thinking high (arquitectura, research), standard = sin flags (ejecución), fast = thinking low (tareas mecánicas). El model/thinking de cada tier se configura en herdr-tools.json (`/herdr`); `model`/`thinking` explícitos ganan campo a campo.",
			}),
		),
		model: Type.Optional(Type.String({ description: "Solo kind pi. `provider/id` explícito (gana al model del tier)." })),
		thinking: Type.Optional(
			Type.Union(
				[Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")],
				{ description: "Solo kind pi. Nivel de thinking explícito (gana al thinking del tier)." },
			),
		),
	},
	{ $id: "HerdrDispatchParams" },
);

const CloseParams = Type.Object(
	{
		targets: Type.Array(Type.String(), { description: "Nombres de agentes despachados por esta sesión (o sus pane_ids)." }),
	},
	{ $id: "HerdrCloseParams" },
);

const WatchParams = Type.Object(
	{
		targets: Type.Array(Type.String(), { description: "Nombres de agentes o pane_ids (w1:p2), tal como salen en herdr_status." }),
		keep: Type.Optional(
			Type.Boolean({
				description:
					"false (default): tras el primer settle se deja de vigilar. true: sigue vigilado y se te notifica en cada settle (retíralo con herdr_unwatch).",
			}),
		),
		label: Type.Optional(
			Type.String({ description: "Texto con el que se nombran sus avisos (default: kind del agente + nombre de su directorio de trabajo)." }),
		),
	},
	{ $id: "HerdrWatchParams" },
);

const UnwatchParams = Type.Object(
	{
		targets: Type.Optional(Type.Array(Type.String(), { description: "Nombres de agentes o pane_ids que dejan de vigilarse. Omitido = todos." })),
	},
	{ $id: "HerdrUnwatchParams" },
);

export interface HerdrToolsDeps {
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd (default cwd of dispatched agents, base of relative taskRef paths). */
	cwd?: string;
	/** pi's agent dir (default: pi's own `getAgentDir()`): the config file, the skills/extensions a list names, the state integration. */
	agentDir?: string;
	/** This extension's entry file as it was loaded (default: this very file): injected into every dispatched pi. */
	selfExtension?: string;
	/** Wire seams (live demos, tests): default to the unix socket at `env.HERDR_SOCKET_PATH`. */
	transport?: Transport;
	events?: EventTransport;
}

/** Seam for tests: pi calls the default export with one argument. */
export type HerdrToolsInject = Partial<HerdrToolsDeps>;

/**
 * `customType` of a dispatch's notifications (settled / blocked / gone): a pi custom MESSAGE,
 * it reaches the LLM and triggers turns. Not to be confused with the session ENTRY of the same
 * name, `DISPATCH_RECORD_TYPE` (persist.ts): that one holds the record and never reaches the LLM.
 */
export const DISPATCH_NOTE_TYPE = "herdr-dispatch";

export default function herdrToolsExtension(pi: ExtensionAPI, inject: HerdrToolsInject = {}) {
	const env = inject.env ?? process.env;
	const home = env.HOME;
	const cwd = inject.cwd ?? process.cwd();
	// pi's own notion of its config dir (`--agent-dir` / PI_CODING_AGENT_DIR aware; today ~/.pi/agent). The
	// child inherits the environment, so it resolves the same resources.
	const agentDir = inject.agentDir ?? getAgentDir();
	// Where this extension was loaded from (verified under pi's jiti loader and under node): the path handed
	// to the child with `-e`, so it gets the herdr tools too.
	const selfExtension = inject.selfExtension ?? import.meta.filename;
	const piResources = { agentDir, home, cwd, selfExtension };
	const client: HerdrClient = createClient({ env, transport: inject.transport, events: inject.events });
	// Durable through the session (spec §6.1): custom entries never reach the LLM. A store
	// failure must not fail the dispatch or the close it describes — reported, that is all.
	const registry = new DispatchRegistry({
		appendOpened: (record) => persist(DISPATCH_RECORD_TYPE, record),
		appendClosed: (agent) => persist(DISPATCH_CLOSE_TYPE, { agent }),
	});
	function persist(customType: string, data: unknown): void {
		try {
			pi.appendEntry(customType, data);
		} catch (err) {
			warn(`herdr-tools: el registro de despachos no se pudo guardar en la sesión — ${withoutPrefix(err)}; un resume no recordará este cambio`);
		}
	}
	const lifecycle = createLifecycle({
		client,
		registry,
		emit: (n: LifecycleNotification) => {
			pi.sendMessage({ customType: DISPATCH_NOTE_TYPE, content: n.content, display: true, details: notificationDetails(n) }, { triggerTurn: true });
		},
		onError: (err) => warn(`herdr-tools: vigilancia de despachos con problemas — ${withoutPrefix(err)}`),
		// The feed is created next and this closure only runs on a later tool call or event.
		onWatchedChanged: () => feed.refresh(),
	});
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		// Returns the promise: the feed awaits it when recovering from a rejected handshake.
		onInvalidate: () => lifecycle.invalidate().catch((err: unknown) => warn(`herdr-tools: vigilancia de despachos con problemas — ${withoutPrefix(err)}`)),
		// A line the protocol does not promise: the stream stays up, the line is only reported.
		onNotice: (reason) => warn(`herdr-tools: línea inesperada en la suscripción de eventos (ignorada) — ${reason}`),
	});

	// Visible warning without a turn. In pi 1.12.0 `runner.emit` captures a throw from
	// a handler and forwards it to `emitError` — it never reaches the user as a message —
	// so everything that fails inside a handler is reported through sendMessage, not thrown.
	// sendMessage is a stub until pi binds the core; handlers run after that.
	function warn(content: string): void {
		pi.sendMessage({ customType: "herdr-tools-error", content, display: true });
	}

	/** What the config file has to say (unknown keys, migration…) is shown once per session, never as a turn. */
	const shownConfigWarnings = new Set<string>();
	function warnConfig(warnings: string[]): void {
		for (const w of warnings) {
			if (shownConfigWarnings.has(w)) continue;
			shownConfigWarnings.add(w);
			warn(`herdr-tools: config con problemas — ${w}`);
		}
	}

	/** After a successful tool call: the tool's result always stands; a refused subscription is a warning. */
	async function rearmFeed(): Promise<void> {
		try {
			await feed.ensureRunning();
		} catch (err) {
			warn(`herdr-tools: suscripción de eventos no disponible — ${withoutPrefix(err)}; los eventos de los despachos pueden no llegar (se reintenta en cada tool call)`);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		// Config warnings (#39): once per session, whatever herdr is up or not.
		warnConfig(loadConfig({ agentDir }).warnings);
		// Registry → ping → snapshot/reconcile → global subscription (spec §6.1). The notices are
		// visible without a turn; a dispatch found done/blocked by the reconcile gets its event
		// (with turn) like any lifecycle event. The start never throws.
		await startSession({
			client,
			registry,
			lifecycle,
			feed,
			branch: ctx.sessionManager.getBranch(),
			notice: (kind, content) => pi.sendMessage({ customType: `herdr-tools-${kind}`, content, display: true }),
		});
	});

	pi.on("session_shutdown", async (event) => {
		feed.stop();
		// Watchers (#35) are memory only: released here, nothing to close for them.
		lifecycle.unwatchAll();
		// Dispatches close on `quit` and `new` only. `reload` / `resume` / `fork` leave them live: the next start of
		// this session reconciles them (re-arms them, or closes what herdr no longer has). Towards ANOTHER session they
		// stay orphaned on purpose: visible in herdr_status, not closable from there (`herdr_close` only closes this
		// session's — the generic close arrives with #37); the session that dispatched them re-arms them if resumed.
		if (event.reason !== "quit" && event.reason !== "new") return;
		// Close everything live, idempotently; one failure never stops the rest and nothing is thrown
		// (pi tears the runtime down right after this handler). Whatever could not be closed is
		// reported: those panes stay open in herdr and nobody is watching them any more — and each
		// close is a session entry, so the next start of this session finds exactly the live ones.
		try {
			const failed = (await lifecycle.closeAll()).filter((outcome) => outcome.outcome === "close-failed");
			if (failed.length > 0) warn(`herdr-tools: despachos que NO se cerraron en el shutdown — ciérralos a mano: ${failed.map(renderClose).join("; ")}`);
		} catch (err) {
			warn(`herdr-tools: cierre de despachos en shutdown incompleto — ${withoutPrefix(err)}`);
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
			const text = await status(client, params, { home, watches: lifecycle.watches() });
			await rearmFeed();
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
			await rearmFeed();
			return { content: [{ type: "text", text }], details: { target: params.target, lines: params.lines ?? READ_DEFAULT_LINES } };
		},
	});

	pi.registerTool({
		name: "herdr_dispatch",
		label: "Herdr Dispatch",
		description:
			"Lanza un agente pi en herdr con un encargo, en UNA llamada, sin bloquearte: abre tab (default), pane (split a la derecha del panel de esta sesión) o workspace nueva, arranca el agente y le envía el encargo. " +
			"Encargo: `task` (texto) o `taskRef` (fichero de encargo reutilizable; `task` se añade entonces como «notas de esta vez»); sin ninguno, error. " +
			"`name` opcional (por defecto slug de la task; colisión con un vivo → sufijo -2…-99; nombre explícito colisionado → error). " +
			"Devuelve ids (agente, pane, task) y vuelve enseguida: el RESULTADO NO está en la respuesta — llega como mensaje que dispara tu turno: `settled (idle|done)` con su salida limpia, `blocked` (espera a un humano; nunca se cierra solo) o `gone` (su pane desapareció). " +
			"Sin keepOpen, al asentar se cierra solo su tab/pane/workspace; con keepOpen:true queda abierto y se te notifica cada settle (ciérralo con herdr_close). " +
			"Valida todo antes de crear nada; si agent.start o el prompt inicial fallan, deshace la topología creada. " +
			"Cómo arranca el pi hijo se controla con skills, extensions, contextFiles, appendSystemPrompt y tier/model/thinking, con defaults configurables en `/herdr`; con kind ≠ pi son error. worktree aún no está disponible.",
		promptSnippet: "despachar un agente pi en herdr con un encargo (el resultado llega como evento)",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: DispatchParams,
		async execute(_id, params) {
			const result = await dispatch(client, params, { env, cwd, agentDir, selfExtension, registry, lifecycle, feed });
			warnConfig(result.configWarnings);
			return { content: [{ type: "text", text: result.text }], details: dispatchDetails(result) };
		},
	});

	pi.registerTool({
		name: "herdr_close",
		label: "Herdr Close",
		description:
			"Cierra despachos de esta sesión (agentes lanzados con herdr_dispatch) por nombre o pane_id: cierra su tab/pane/workspace y marca el despacho como cerrado. " +
			"Idempotente y una línea por objetivo (cerrado / ya estaba cerrado / NO cerrado con el motivo / no es un despacho de esta sesión). " +
			"Un despacho bloqueado (blocked) se puede cerrar así. Cerrar paneles que esta sesión no despachó llega en otro ticket.",
		promptSnippet: "cerrar agentes despachados por esta sesión",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		parameters: CloseParams,
		async execute(_id, params) {
			const text = await closeDispatches({ client, lifecycle, registry }, params);
			await rearmFeed();
			return { content: [{ type: "text", text }], details: { targets: params.targets } };
		},
	});

	pi.registerTool({
		name: "herdr_watch",
		label: "Herdr Watch",
		description:
			"Vigila agentes de herdr que esta sesión NO despachó (abiertos a mano, por otro pi u otra herramienta) y recibe sus avisos como mensajes que disparan tu turno: " +
			"`settled (idle|done)` con su salida limpia, `blocked` (espera a un humano; nunca se cierra solo) y `gone` (su pane desapareció o su agente salió). " +
			" Nunca cierra nada. " +
			"`targets` = nombres de agente o pane_ids (w1:p2), tal como salen en herdr_status; los que no existen se nombran en la respuesta junto a los disponibles, y los que existen se vigilan igualmente. " +
			"Con `keep` (default false) se deja de vigilar tras el primer settle; con `keep:true` se avisa en cada settle. " +
			"Un despacho de esta sesión (herdr_dispatch ya te avisa) y tu propio panel son error. " +
			"Un agente que ya está working avisa cuando asienta; si ya está blocked, avisa en el acto. Si ya está idle|done no avisa nada hasta que trabaje y asienta.",
		promptSnippet: "que te avisen de un agente de herdr que no despachaste (settled / blocked / gone)",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: WatchParams,
		async execute(_id, params) {
			const result = await watch(client, params, { lifecycle, registry, env });
			await rearmFeed();
			return { content: [{ type: "text", text: result.text }], details: { watching: result.watching, notFound: result.notFound } };
		},
	});

	pi.registerTool({
		name: "herdr_unwatch",
		label: "Herdr Unwatch",
		description:
			"Deja de vigilar agentes de herdr (los que herdr_status marca como `(vigilado)`): por nombre o pane_id, o TODOS si omites `targets`. " +
			"Tras la llamada no te llega ningún aviso más de esos paneles. No cierra nada.",
		promptSnippet: "dejar de vigilar agentes de herdr",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: UnwatchParams,
		async execute(_id, params) {
			const text = await unwatch(client, params, { lifecycle });
			await rearmFeed();
			return { content: [{ type: "text", text }], details: { targets: params.targets ?? null } };
		},
	});

	// /herdr (spec §8): the dispatch defaults — see them, set one, reset one or all. Pure logic in config.ts.
	const { path: configPath } = configPaths(agentDir);
	const resourceNames = () => ({ skillNames: listSkillNames(piResources), extensionNames: listExtensionNames(piResources) });
	pi.registerCommand("herdr", {
		description: "Defaults de herdr_dispatch: ver la config efectiva, fijar una key (/herdr config <key> <valor>) o volver a builtin (/herdr config reset [key])",
		getArgumentCompletions: (argumentPrefix) => configCompletions(argumentPrefix, resourceNames()),
		handler: async (args, ctx: ExtensionCommandContext) => {
			const notify = (message: string, type: "info" | "error"): void => ctx.ui.notify(message, type);
			// A user command reports a failed write (§10) instead of throwing a raw EACCES out of the handler.
			const persist = (contents: object): boolean => {
				try {
					saveConfig(configPath, contents);
					return true;
				} catch (err) {
					notify(`herdr-tools: no se pudo escribir ${configPath} — ${err instanceof Error ? err.message : String(err)}`, "error");
					return false;
				}
			};
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0 || (parts.length === 1 && parts[0] === "config")) {
				notify(formatConfigStatus(loadConfig({ agentDir })), "info");
				return;
			}
			if (parts[0] !== "config") {
				notify(`herdr-tools: subcomando desconocido "${parts[0]}" (config)`, "error");
				return;
			}
			if (parts[1] === "reset") {
				const key = parts[2];
				if (key === undefined) {
					// A total reset empties the file on purpose (spec: "reset sin argumentos → vuelve a builtin").
					if (persist({})) notify("herdr-tools: config vaciada (todo builtin) — afecta al siguiente despacho", "info");
					return;
				}
				const parsed = parseConfigKey(key);
				if (!parsed) {
					notify(`herdr-tools: key desconocida "${key}" (${allConfigKeys().join(", ")})`, "error");
					return;
				}
				if (persist(withoutConfigKey(readRawConfig(configPath), parsed))) notify(`herdr-tools: ${key} vuelto a builtin — afecta al siguiente despacho`, "info");
				return;
			}
			const key = parseConfigKey(parts[1] ?? "");
			if (!key) {
				notify(`herdr-tools: key desconocida "${parts[1]}" (${allConfigKeys().join(", ")})`, "error");
				return;
			}
			const raw = parts.slice(2).join(" ");
			if (!raw) {
				const options = configValueOptions(key, resourceNames());
				notify(`herdr-tools: falta el valor de ${key.key} — ${options.length > 0 ? options.join(" | ") : "texto libre"}`, "error");
				return;
			}
			const value = parseConfigValue(key, raw);
			if (!value.ok) {
				notify(`herdr-tools: valor "${raw}" no válido para ${key.key} — ${value.why}`, "error");
				return;
			}
			if (persist(withConfigValue(readRawConfig(configPath), key, value.value))) {
				notify(`herdr-tools: ${key.key} = ${formatValue(value.value)} (config) — afecta al siguiente despacho`, "info");
			}
		},
	});
}

/** What a notification carries besides its text: a dispatch's agent and state, or the watch it belongs to (#35). */
function notificationDetails(n: LifecycleNotification): Record<string, unknown> {
	if ("watch" in n) {
		return { watch: true, label: n.watch.label, agent: n.watch.agent ?? null, paneId: n.watch.paneId, kind: n.kind, ...(n.kind === "settled" ? { state: n.state, keep: n.watch.keep } : {}) };
	}
	return { agent: n.agent, kind: n.kind, ...(n.kind === "settled" ? { state: n.state, keepOpen: n.keepOpen } : {}) };
}

function dispatchDetails(r: DispatchResult): Record<string, unknown> {
	return { agent: r.agent, taskId: r.taskId, paneId: r.paneId, tabId: r.tabId, workspaceId: r.workspaceId, keepOpen: r.keepOpen, initialBlocked: r.initialBlocked };
}
