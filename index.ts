/**
 * herdr-tools — pi extension to operate herdr over its unix socket (spec #32).
 *
 * This file is the ONLY place that imports pi. Everything it uses lives below
 * in `src/` (transport ← client ← intents/jobs/session) and is tested without pi.
 *
 * Tool contract for the model (§4): every tool returns text meant to be read
 * by the model and fails by throwing `Error` with the `herdr-tools:` prefix.
 * Outside herdr the tools are registered all the same and fail with a clear
 * `sin herdr (…)` error.
 *
 * Stateless (#65): nothing is persisted, nothing is read from a config file and
 * nothing re-arms at `session_start`. The session keeps two in-memory registries
 * only — the panes without an agent that the model opened (#37: herdr_open,
 * herdr_run's own) and the agents it launched with herdr_launch (#56) — and both
 * are empty again on every start. Waiting for an agent is a job (herdr_watch,
 * herdr_delegate; #62), never a subscription of this extension — with one
 * exception, #92: the launches this session prompted are followed by the
 * extension's own watcher (one timer over the live records), whose notices
 * (SETTLED/BLOCKED/GONE/TIMEOUT) are messages that start this session's turn.
 */
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createClient, type HerdrClient } from "./src/client/herdr.ts";
import { machineReadClientFor } from "./src/client/machine.ts";
import { listSavedMachines, type MachineLister } from "./src/machine.ts";
import type { Transport } from "./src/transport/socket.ts";
import { closeTargets } from "./src/intents/close.ts";
import { sendKeys } from "./src/intents/keys.ts";
import { ASK_LINES, ASK_TIMEOUT_MAX_MS, ASK_TIMEOUT_MS, ask } from "./src/intents/ask.ts";
import { send } from "./src/intents/send.ts";
import { openPanel } from "./src/intents/open.ts";
import { launch, type LaunchResult } from "./src/intents/launch.ts";
import { agent } from "./src/intents/agent.ts";
import { DURATION_FORMS } from "./src/duration.ts";
import { presetsDirFor } from "./src/presets.ts";
import { runCommand } from "./src/intents/run.ts";
import { layout } from "./src/intents/layout.ts";
import { readAgentOutput } from "./src/intents/read.ts";
import { READ_DEFAULT_LINES } from "./src/readclean.ts";
import { watchJob } from "./src/intents/watch-job.ts";
import { STATUS_DEFAULT_LINES, STATUS_MAX_AGENT_READS, status } from "./src/intents/status.ts";
import { gitRunner } from "./src/git.ts";
import { OwnedRegistry } from "./src/session/owned.ts";
import { LaunchRegistry } from "./src/session/launches.ts";
import { createWatcher } from "./src/watcher/watcher.ts";
import { delegate, type MonitorSeam } from "./src/intents/delegate.ts";
import { isRecord } from "./src/herdr-types.ts";

const MACHINE_DESCRIPTION =
	"Máquina guardada en herdr (etiqueta o id de `herdr machine list`): el resultado es el de esa máquina, leído por `herdr --machine` sin tocar la local. " +
	"Desconocida o deshabilitada → error con las guardadas; inalcanzable → error explícito con el motivo, nunca el árbol local.";
const machineParam = () => Type.Optional(Type.String({ description: MACHINE_DESCRIPTION }));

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
		machine: machineParam(),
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
		machine: machineParam(),
	},
	{ $id: "HerdrReadParams" },
);

/**
 * What `herdr_launch` (#56) and every item of `herdr_delegate` take with the same meaning: the task and its
 * file, where the agent works, and the pi CLI flags (#39) with their tiers. The tiers are the builtin three
 * (R3): nothing is read from a config file (#65).
 */
const AGENT_PARAMS = {
	task: Type.Optional(
		Type.String({
			description:
				"Texto del encargo. Excluyente con taskRef salvo que quieras ambas: entonces taskRef es el encargo y task son las «notas de esta vez» que se añaden al final.",
		}),
	),
	taskRef: Type.Optional(
		Type.String({ description: "Path a un fichero de encargo reutilizable (~/… se expande; relativo a TU cwd). Su contenido ES el encargo; opcionalmente task añade notas." }),
	),
	cwd: Type.Optional(Type.String({ description: "Directorio de trabajo del agente (default: tu cwd)." })),
	kind: Type.Optional(Type.String({ description: "Tipo de agente (default pi). Con kind ≠ pi, los flags de la CLI de pi son error." })),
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
		Type.Boolean({ description: "Solo kind pi. false (default): `--no-context-files` (el encargo lleva el contexto). true: pi descubre AGENTS.md/CLAUDE.md nativamente." }),
	),
	appendSystemPrompt: Type.Optional(
		Type.String({ description: "Solo kind pi. Texto o path que pi añade al system prompt del agente (`--append-system-prompt`; si el path existe, su contenido)." }),
	),
	tier: Type.Optional(
		Type.Union([Type.Literal("frontier"), Type.Literal("standard"), Type.Literal("fast")], {
			description:
				"Solo kind pi. Nivel del agente: frontier = thinking high (arquitectura, research), standard = sin flags (ejecución), fast = thinking low (tareas mecánicas). Tiers builtin solamente — nada se lee de un fichero de config; `model`/`thinking` explícitos ganan campo a campo.",
		}),
	),
	model: Type.Optional(Type.String({ description: "Solo kind pi. `provider/id` explícito (gana al model del tier)." })),
	thinking: Type.Optional(
		Type.Union(
			[Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")],
			{ description: "Solo kind pi. Nivel de thinking explícito (gana al thinking del tier)." },
		),
	),
};

const OpenParams = Type.Object(
	{
		cwd: Type.Optional(Type.String({ description: "Directorio del panel (default: tu cwd). Debe existir." })),
		label: Type.Optional(Type.String({ description: "Label del tab o workspace (default: basename del cwd). Un pane no lleva label." })),
		topology: Type.Optional(
			Type.Union([Type.Literal("tab"), Type.Literal("pane"), Type.Literal("workspace")], {
				description: "tab (default; tab nueva en la workspace de esta sesión) | pane (split a la derecha del panel de esta sesión) | workspace (nueva).",
			}),
		),
		direction: Type.Optional(Type.Union([Type.Literal("right"), Type.Literal("down")], { description: "Solo con topology pane (default right)." })),
	},
	{ $id: "HerdrOpenParams" },
);

const LayoutParams = Type.Object(
	{
		action: Type.Union(
			[Type.Literal("move"), Type.Literal("swap"), Type.Literal("resize"), Type.Literal("zoom"), Type.Literal("split"), Type.Literal("rename"), Type.Literal("focus")],
			{ description: "Qué hacer con el objetivo (un comando herdr por acción)." },
		),
		pane: Type.Optional(Type.String({ description: "Objetivo: pane_id (w1:p2) o nombre de agente (su pane) donde se espera un pane." })),
		tab: Type.Optional(Type.String({ description: "Tab de destino del move (el pane entra como split en ese tab; sin newTab/workspace/label), o el tab de rename/focus (w1:t2)." })),
		workspace: Type.Optional(Type.String({ description: "Workspace (w3) donde va el newTab del move, o el workspace de rename/focus." })),
		newTab: Type.Optional(Type.Boolean({ description: "move: a un tab nuevo (en `workspace`, si no en la workspace del pane; sin tab/targetPane/direction/ratio). Con `label` como su label." })),
		targetPane: Type.Optional(
			Type.String({ description: "move: junto a qué pane del tab de destino (requiere tab). swap: el otro pane de la pareja explícita (en vez de direction). En ambos: id de pane o nombre de agente." }),
		),
		direction: Type.Optional(
			Type.Union(
				[Type.Literal("left"), Type.Literal("right"), Type.Literal("up"), Type.Literal("down")],
				{ description: "move/split: right|down (default right). swap/resize: left|right|up|down (obligatorio)." },
			),
		),
		ratio: Type.Optional(Type.Number({ description: "move/split: tamaño del pane nuevo, entre 0 y 1 (default de herdr)." })),
		amount: Type.Optional(Type.Number({ description: "resize: cuánto (default de herdr)." })),
		mode: Type.Optional(Type.Union([Type.Literal("on"), Type.Literal("off"), Type.Literal("toggle")], { description: "zoom (default toggle)." })),
		label: Type.Optional(Type.String({ description: "rename: el label nuevo (obligatorio). move + newTab: el label del tab nuevo." })),
		cwd: Type.Optional(Type.String({ description: "split: cwd del pane nuevo (default: el del pane partido)." })),
	},
	{ $id: "HerdrLayoutParams" },
);

/** What both launch tools return as `details`: the ids and the outcome of a launch. */
function launchDetails(result: LaunchResult) {
	return {
		name: result.name,
		paneId: result.paneId,
		tabId: result.tabId,
		workspaceId: result.workspaceId,
		cwd: result.cwd,
		...(result.branch ? { branch: result.branch } : {}),
		...(result.setup ? { setup: result.setup } : {}),
		...(result.note ? { note: result.note } : {}),
		blocked: result.blocked,
	};
}

/** `herdr_launch` (#56): the shared params, with its own task (optional), name, topology (default: workspace) and tier text (R3: builtin tiers only). */
const LaunchParams = Type.Object(
	{
		...AGENT_PARAMS,
		task: Type.Optional(
			Type.String({
				description:
					"Texto del encargo. Excluyente con taskRef salvo que quieras ambas: entonces taskRef es el encargo y task son las «notas de esta vez» que se añaden al final. Sin encargo el agente arranca idle.",
			}),
		),
		name: Type.Optional(
			Type.String({
				description:
					"Nombre del agente (^[a-z][a-z0-9_-]{0,31}$). Por defecto un slug de la task; sin task, `pi`. Un nombre explícito que colisiona con un agente vivo da error y te sugiere -2.",
			}),
		),
		topology: Type.Optional(
			Type.Union([Type.Literal("workspace"), Type.Literal("tab"), Type.Literal("pane")], {
				description:
					"workspace (default; workspace nueva con label = nombre del agente) | tab (tab nueva en la workspace de esta sesión) | pane (split a la derecha del panel de esta sesión).",
			}),
		),
		worktree: Type.Optional(
			Type.Boolean({
				description:
					"true por defecto cuando cwd está en un repo git: el agente trabaja en un worktree propio (rama <name> = directorio = label = nombre del agente, en ~/.local/share/herdr/worktrees/<repo>/<name>, creado desde la rama por defecto) dentro de una workspace de herdr solo para él; `topology` no aplica y se ignora. false → lanzamiento normal con topology. true fuera de un repo → error de validación; sin el flag fuera de un repo → lanzamiento normal (la respuesta lo dice). El setup corre en su panel ANTES de arrancar el agente; si falla, se deshace todo y el agente nunca arranca.",
			}),
		),
		setupCommand: Type.Optional(
			Type.String({
				description:
					"Solo con worktree. Comando de preparación de UNA línea que corre en el panel del worktree antes de arrancar el agente (el shell interactivo del usuario lo teclea tal cual). Ausente o \"auto\": se detecta por el lockfile (pnpm-lock.yaml → pnpm install --frozen-lockfile, bun.lock/bun.lockb → bun install, yarn.lock → yarn install --immutable, uv.lock → uv sync --locked, package-lock.json → npm ci; sin lockfile conocido, nada — el resultado lo dice). \"none\": sin setup. Sin `;` (un comando anterior podría fallar y dar OK igual), sin empezar por `#` (comentario). Máximo 10 min y sin comillas sin cerrar; si falla o no termina, todo se deshace y el agente no arranca.",
			}),
		),
		timeout: Type.Optional(
			Type.String({
				description: "#92: reloj del watcher mientras el agente trabaja — 30s, 45m, 2h (entero > 0 con unidad s|m|h). Al agotarse recibirás TIMEOUT <nombre> <panel> con sus últimas líneas; lo lanzado SIGUE en herdr (no se cierra). Sin él, no hay reloj.",
			}),
		),
		close: Type.Optional(
			Type.Boolean({
				description: "#92: true → al asentar limpio (idle|done) el watcher cierra lo lanzado (CLOSED en el aviso). Nunca en BLOCKED, GONE o TIMEOUT: ahí lo cierras tú con herdr_close. Default false.",
			}),
		),
		label: Type.Optional(
			Type.String({
				description: "El label de la workspace (o tab) que se crea; default = nombre del agente. Sin efecto con worktree (ahí el label es el nombre del agente).",
			}),
		),
	},
	{ $id: "HerdrLaunchParams" },
);

/** `herdr_agent` (#93, D26): a preset by name, plus the few fields the call may pass on top of it. The rest comes from the preset. */
const AgentParams = Type.Object(
	{
		preset: Type.String({
			description:
				"Nombre del preset: master | orchestrator | worker | reviewer | scratch, o uno del fichero del usuario (~/.pi/agent/herdr-tools/presets.json, leído en cada llamada: sin reload). Desconocido → error con los disponibles y no se lanza nada.",
		}),
		task: AGENT_PARAMS.task,
		taskRef: AGENT_PARAMS.taskRef,
		cwd: AGENT_PARAMS.cwd,
		name: LaunchParams.properties.name,
		worktree: Type.Optional(Type.Boolean({ description: "Gana al del preset: true → worktree propio (como en herdr_launch), false → lanzamiento normal con la topology del preset." })),
		timeout: Type.Optional(Type.String({ description: `Gana al del preset. Una duración: ${DURATION_FORMS} (un número entero son segundos).` })),
	},
	{ $id: "HerdrAgentParams" },
);

/** The launch params an item may carry, or the whole batch as defaults: `AGENT_PARAMS` without its own task fields — and without `name`, which is per item only (it could only collide as a default). */
const DELEGATE_FIELDS = {
	kind: AGENT_PARAMS.kind,
	cwd: AGENT_PARAMS.cwd,
	skills: AGENT_PARAMS.skills,
	extensions: AGENT_PARAMS.extensions,
	contextFiles: AGENT_PARAMS.contextFiles,
	appendSystemPrompt: AGENT_PARAMS.appendSystemPrompt,
	tier: AGENT_PARAMS.tier,
	model: AGENT_PARAMS.model,
	thinking: AGENT_PARAMS.thinking,
	topology: LaunchParams.properties.topology,
};

/** #61: the job params of `herdr_delegate` — a default of the batch and a per-item override, like the launch params. They belong to the settle job, never to the launch (`HerdrLaunchParams` stays without them). */
const JOB_FIELDS = {
	keep: Type.Optional(
		Type.Boolean({
			description:
				"El job de asentamiento en modo keep: tras cada asentamiento imprime KEPT <tab | panel> en vez de cerrar y avisa de CADA ronda (SETTLED, sus líneas, KEPT); el siguiente turno lo envías con herdr_send y lo cierras con herdr_close. Por defecto false: una sola ronda y cierra.",
		}),
	),
	timeoutMinutes: Type.Optional(
		Type.Number({
			exclusiveMinimum: 0,
			description:
				"Reloj del propio job, en minutos (nunca el timeout_ms de pi-monitor): al agotarse mata al hijo, imprime TIMEOUT <nombre> <panel> <tab> con sus últimas líneas y cierra lo lanzado (exit 4). Con un hijo bloqueado sigue corriendo. Sin él no hay reloj.",
		}),
	),
};

const DelegateItemParams = Type.Object({ ...AGENT_PARAMS, ...DELEGATE_FIELDS, ...JOB_FIELDS, name: LaunchParams.properties.name }, { $id: "HerdrDelegateItemParams" });

/**
 * `herdr_delegate` (#60, #61; spec D3/D4): one-shot delegation in a batch. Every launch param at the top level
 * is the default of each item; an item overrides what it wants. `keep` and `timeoutMinutes` (#61) are the job's
 * params: the same mechanism (a top-level default, a per-item override), and they never reach the launch. The task
 * is required per item (checked in the handler,
 * so one bad item does not stop the others). `name` is per item only: as a
 * default it could only collide (every item would want the same name), and the handler drops it if a model
 * sends it at the top level anyway.
 */
const DelegateParams = Type.Object(
	{
		...DELEGATE_FIELDS,
		...JOB_FIELDS,
		tasks: Type.Array(DelegateItemParams, {
			minItems: 1,
			description:
				"Encargos, en orden, uno cada vez (R-60c). Cada item: task o taskRef (obligatorio), cualquier parámetro de lanzamiento y de job (keep, timeoutMinutes) que quiera cambiar; los parámetros de arriba valen para todos.",
		}),
	},
	{ $id: "HerdrDelegateParams" },
);

const RunParams = Type.Object(
	{
		command: Type.String({ description: "Comando que se teclea en el panel (tal cual, con enter al final)." }),
		pane: Type.Optional(
			Type.String({
				description: "pane_id (w1:p2) de un panel existente donde ejecutarlo (no se crea ni se cierra nada). Omitido: se abre un pane propio (split a la derecha del panel de esta sesión).",
			}),
		),
		cwd: Type.Optional(Type.String({ description: "Solo sin pane: directorio del pane propio (default: tu cwd)." })),
		waitOutput: Type.Optional(
			Type.Object(
				{
					match: Type.Optional(Type.String({ description: "Substring que debe aparecer en una línea de salida (excluyente con regex)." })),
					regex: Type.Optional(Type.String({ description: "Expresión regular (sintaxis Rust regex) que debe casar una línea entera por anywhere-match (excluyente con match)." })),
					timeoutMs: Type.Optional(Type.Integer({ minimum: 0, description: "Cuánto esperar como máximo (default 600000 = 10 min; máximo 600000)." })),
					lines: Type.Optional(Type.Integer({ minimum: 1, description: "Líneas de salida limpia que devuelve y ventana de búsqueda (default 40; mínimo 1)." })),
				},
				{ description: "Esperar una línea de la salida: exactamente uno de match o regex. Sin waitOutput la llamada es fire-and-forget." },
			),
		),
		keep: Type.Optional(Type.Boolean({ description: "Solo sin pane: true conserva el pane propio al terminar (default: se cierra solo tras la espera o el timeout)." })),
	},
	{ $id: "HerdrRunParams" },
);

const KeysParams = Type.Object(
	{
		target: Type.String({ description: "Nombre de agente o pane_id (w1:p2), tal como salen en herdr_status." }),
		keys: Type.Array(Type.String(), {
			minItems: 1,
			description:
				"Teclas en la sintaxis de herdr (verificado): nombres enter, return, esc, escape, tab, backspace, space, up, down, left, right, minus, plus…, f1..f99; un carácter (h, 7, +); mod+…+base con ctrl|control|shift|alt|super|meta|cmd (ctrl+c, shift+tab, alt+x); C-c = ctrl+c. SIN guiones: ctrl-c no vale, es ctrl+c. home/end/insert/delete/pageup no existen. Para texto usa herdr_run.",
		}),
	},
	{ $id: "HerdrKeysParams" },
);

const SendParams = Type.Object(
	{
		to: Type.String({ description: "Nombre de agente o pane_id (w1:p2) del receptor, tal como salen en herdr_status." }),
		text: Type.String({ description: "El mensaje. Llega con la trama `[Mensaje de <tú> <tu pane>]` delante: el receptor sabe quién habla." }),
		interrupt: Type.Optional(
			Type.Boolean({
				description:
					"true: si el receptor está verificado working, el mensaje entra como steering y ADEMÁS se le envía `esc` (aborta la tool call en curso). A un receptor idle/done/blocked nunca se le envía esc. Verificado en vivo (pi 1.12): tras el abort el mensaje queda en el editor del receptor sin enviar; cuando el ciclo de vida ve ese asentamiento (≤ 5 s) le envía un `enter` (solo si está verificado idle|done) y lo procesa como turno nuevo: recibirás `[nombre] interrupt: … recibirás su settled`. Si está blocked o el enter falla, recibirás `[nombre] interrupted — …` (el despacho sigue vivo). Ojo: si un humano había dejado texto tecleado en el editor del receptor, el enter lo envía junto con el mensaje.",
			}),
		),
	},
	{ $id: "HerdrSendParams" },
);

const AskParams = Type.Object(
	{
		to: Type.String({ description: "Nombre de agente o pane_id (w1:p2) a quien preguntas, tal como salen en herdr_status." }),
		text: Type.String({ description: "La pregunta, breve. Llega con la trama `[Pregunta de <tú> <tu pane> — responde brevemente ahora; tu respuesta se entrega a <tú>]` delante." }),
		timeoutMs: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: ASK_TIMEOUT_MAX_MS,
				description: `Cuánto esperar como máximo a que el receptor asiente (default ${ASK_TIMEOUT_MS}; máximo ${ASK_TIMEOUT_MAX_MS}). Al agotarse NO es un error: resultado timeout con su estado y últimas líneas.`,
			}),
		),
		lines: Type.Optional(Type.Integer({ minimum: 1, description: `Últimas N líneas limpias de su respuesta (default ${ASK_LINES}; mínimo 1).` })),
	},
	{ $id: "HerdrAskParams" },
);

const CloseParams = Type.Object(
	{
		targets: Type.Array(Type.String(), {
			description:
				"Agentes lanzados por esta sesión (nombre o pane_id) o paneles/tabs/workspaces por id o label: los creados por esta sesión (herdr_launch/open/run) se cierran sin más; cualquier otro requiere force.",
		}),
		force: Type.Optional(
			Type.Boolean({
				description: "Cierra también lo que esta sesión NO creó y lo que tiene un agente vivo dentro. Sin force, la respuesta dice qué hay vivo ahí y no cierra nada ajeno.",
			}),
		),
	},
	{ $id: "HerdrCloseParams" },
);

// #62: one target per call — an agent (its settle) or a pane (a predicate on its shell). No `required`: exactly one of agent/pane is checked in the handler.
const WatchParams = Type.Object(
	{
		agent: Type.Optional(
			Type.String({
				description: "Nombre de agente o pane_id (w1:p2) con agente, tal como salen en herdr_status. Su settle (o su IDLE) te llega como aviso.",
			}),
		),
		pane: Type.Optional(
			Type.String({
				description: "pane_id (w1:p2) de un panel con un shell: el predicado por defecto es «su comando terminó». Si el panel tiene agente, prefiere `agent`.",
			}),
		),
		keep: Type.Optional(
			Type.Boolean({
				description:
					"false (default): el job termina tras su primer aviso. true: sigue vigilando y te avisa en cada settle del agente / cada fin de comando del panel, hasta que lo pares con monitor_stop. No con match/regex.",
			}),
		),
		match: Type.Optional(
			Type.String({
				description: "Solo con pane (sin keep): substring que debe aparecer en una línea de la salida del panel (semántica de herdr_run waitOutput; excluyente con regex).",
			}),
		),
		regex: Type.Optional(
			Type.String({
				description:
					"Solo con pane (sin keep): expresión regular (sintaxis Rust regex) que debe casar una línea entera por anywhere-match (excluyente con match). Anclada (^FIN$): la línea del comando tecleado también es salida.",
			}),
		),
		lines: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 12,
				description: "Últimas líneas limpias del objetivo que lleva el aviso tras la línea de protocolo (default 10; máximo 12: el presupuesto del aviso).",
			}),
		),
	},
	{ $id: "HerdrWatchParams" },
);

/** The slice of pi's execute context that the monitor seam needs (#60, #62). */
interface MonitorContext {
	tools: ReadonlyArray<{ name: string }>;
	executeTool(name: string, args: unknown): Promise<{ isError?: boolean; result?: { content?: unknown; details?: unknown } }>;
}

/**
 * The seam: pi-monitor's `monitor` tool, when this pi loaded it. The nested call goes through pi's own validation and
 * hooks; `details.logs` (the job's stdout/stderr files) is passed through for the tools that return it. A pi that
 * gives no execution context (bare tool calls, the tests' glue) has no nested call to make: no monitor.
 */
function monitorSeam(ctx: MonitorContext | undefined): MonitorSeam {
	return {
		hasMonitor: ctx?.tools.some((t) => t.name === "monitor") === true,
		async startJob(args) {
			if (!ctx) throw new Error("herdr-tools: monitorSeam.startJob called without an execution context");
			const outcome = await ctx.executeTool("monitor", args);
			const details = isRecord(outcome.result?.details) ? outcome.result.details : {};
			const content = outcome.result?.content;
			return {
				isError: outcome.isError === true,
				taskId: typeof details.taskId === "string" ? details.taskId : undefined,
				logs: details.logs,
				text: Array.isArray(content) ? content.map((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n") : "",
			};
		},
	};
}

export interface HerdrToolsDeps {
	env: Record<string, string | undefined>;
	/** The orchestrator's cwd (default cwd of launched agents, base of relative taskRef paths). */
	cwd?: string;
	/** pi's agent dir (default: pi's own `getAgentDir()`): the skills/extensions a list names, the state integration. */
	agentDir?: string;
	/** This extension's entry file as it was loaded (default: this very file): injected into every launched pi. */
	selfExtension?: string;
	/** The shipped presets (default: `presets/` next to this extension's entry file). */
	presetsDir?: string;
	/** Wire seam (live demos, tests): default to the unix socket at `env.HERDR_SOCKET_PATH`. */
	transport?: Transport;
}

/** Seam for tests: pi calls the default export with one argument. */
export type HerdrToolsInject = Partial<HerdrToolsDeps>;

export default function herdrToolsExtension(pi: ExtensionAPI, inject: HerdrToolsInject = {}) {
	const env = inject.env ?? process.env;
	const home = env.HOME;
	/** The saved machines of the local tree's last line: read from herdr's config, never probed (#58). */
	const listMachines: MachineLister = () => listSavedMachines(env);
	const cwd = inject.cwd ?? process.cwd();
	// pi's own notion of its config dir (`--agent-dir` / PI_CODING_AGENT_DIR aware; today ~/.pi/agent). The
	// child inherits the environment, so it resolves the same resources.
	const agentDir = inject.agentDir ?? getAgentDir();
	// Where this extension was loaded from (verified under pi's jiti loader and under node): the path handed
	// to the child with `-e`, so it gets the herdr tools too.
	const selfExtension = inject.selfExtension ?? import.meta.filename;
	const presetsDir = inject.presetsDir ?? presetsDirFor(selfExtension);
	const client: HerdrClient = createClient({ env, transport: inject.transport });
	// Panes without an agent that this session opened (#37): herdr_open's and herdr_run's own. Memory only.
	const owned = new OwnedRegistry();
	// Agents this session launched with herdr_launch (#56): nothing waits for them, nothing is persisted. Memory only.
	const launches = new LaunchRegistry();
	// #92: the extension's own watcher — one timer over the live launches it prompted; a settle, a blocked, a gone or a timeout is a message that starts this session's turn.
	const watcher = createWatcher({
		client,
		launches,
		deliver: (text) => void pi.sendMessage({ customType: "herdr-tools", content: text, display: true }, { triggerTurn: true }),
	});
	// #65 still holds at load: no handler, no timer. Both come with the first prompted launch, never before.
	let armed = false;
	const armWatcher = () => {
		if (armed) return;
		armed = true;
		pi.on("session_shutdown", () => watcher.stop());
		watcher.start();
	};
	// Git from this process for the launch's worktree (#38 and its rollback).
	const git = gitRunner;

	pi.registerTool({
		name: "herdr_status",
		label: "Herdr Status",
		description:
			"Cómo van las cosas en herdr: árbol workspaces → tabs → paneles con sus agentes. " +
			"Por agente: `● nombre kind pane_id estado cwd \"título\"` y sus últimas líneas limpias (sin chrome del TUI); paneles sin agente como `○`. " +
			"Estados: idle | working | blocked (espera aprobación/input de un humano — nunca se resuelve solo) | done (terminado y aún no visto) | unknown. " +
			"Sin scope = todo; con scope (workspace_id / tab_id / pane_id / nombre) = solo esa rama con el detalle del agente. " +
			`lines = líneas por agente (default ${STATUS_DEFAULT_LINES}, 0 = ninguna). Lee como máximo ${STATUS_MAX_AGENT_READS} agentes por llamada: usa scope si hay más. ` +
			"Un agente working se lee por su pantalla visible, marcado con '(agente working — pantalla visible)'. " +
			`machine: el árbol de esa máquina guardada, con el mismo renderer, los mismos límites y paths absolutos. Sin machine, el árbol local termina con una línea \`máquinas guardadas: label (target, enabled|disabled)\` (de \`herdr machine list\`, sin sondearlas).`,
		promptSnippet: "ver cómo van los agentes y paneles de herdr (árbol completo o una rama)",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: StatusParams,
		async execute(_id, params) {
			const remote = params.machine !== undefined ? await machineReadClientFor({ env, machine: params.machine }) : undefined;
			const text = await status(remote?.client ?? client, params, remote ? { home: undefined } : { home, owned: owned.live(), launched: launches.live(), machines: listMachines });
			return {
				content: [{ type: "text", text }],
				details: { scope: params.scope ?? null, lines: params.lines ?? STATUS_DEFAULT_LINES, machine: remote?.machine.label ?? null },
			};
		},
	});

	pi.registerTool({
		name: "herdr_read",
		label: "Herdr Read",
		description:
			"Salida limpia (recent-unwrapped) de un agente por nombre, o de un panel por pane_id (w1:p2). " +
			`Devuelve exactamente las últimas \`lines\` líneas limpias (default ${READ_DEFAULT_LINES}) — sin reglas, statusline ni spinners del TUI. ` +
			"Si el objetivo no existe, el error lista los agentes disponibles. " +
			"Fuera de herdr falla con `herdr-tools: sin herdr (…)`. " +
			"machine: lee el agente o panel de esa máquina guardada, con la misma semántica que en local.",
		promptSnippet: "leer la salida limpia de un agente o panel de herdr",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: ReadParams,
		async execute(_id, params) {
			const remote = params.machine !== undefined ? await machineReadClientFor({ env, machine: params.machine }) : undefined;
			const text = await readAgentOutput(remote?.client ?? client, params);
			return { content: [{ type: "text", text }], details: { target: params.target, lines: params.lines ?? READ_DEFAULT_LINES, machine: remote?.machine.label ?? null } };
		},
	});

	pi.registerTool({
		name: "herdr_close",
		label: "Herdr Close",
		description:
			"Cierra lo que esta sesión creó — agentes lanzados con herdr_launch (nombre o pane_id), paneles/tabs/workspaces de herdr_open y los panes propios conservados de herdr_run — por id o label, sin más. " +
			"Cualquier otra cosa (abierta a mano, por otro pi, lanzamiento de otra sesión) solo con force:true: sin force la respuesta NO la cierra y te dice qué hay vivo ahí (agentes o un shell sin agente). " +
			"Un agente blocked se puede cerrar así. Tu propio panel nunca se cierra. Idempotente, una línea por objetivo (cerrado / NO cerrado con el motivo / no existe con lo disponible).",
		promptSnippet: "cerrar agentes lanzados, paneles o tabs de esta sesión (o ajenos con force)",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		parameters: CloseParams,
		async execute(_id, params) {
			const text = await closeTargets({ client, owned, launches, env }, params);
			return { content: [{ type: "text", text }], details: { targets: params.targets, force: params.force === true } };
		},
	});

	pi.registerTool({
		name: "herdr_open",
		label: "Herdr Open",
		description:
			"Abre un workspace, tab o panel VACÍO (sin agente) en herdr sin robar el foco: tab (default; en la workspace de esta sesión), pane (split a la derecha o abajo del panel de esta sesión) o workspace nueva. " +
			"`cwd` default tu cwd (debe existir); `label` default basename del cwd. Devuelve sus ids (workspaceId, tabId, paneId): úsalos con herdr_run({pane}) o herdr_keys. " +
			"Lo abierto queda registrado como de esta sesión: ciérralo con herdr_close (sin force).",
		promptSnippet: "abrir un tab, panel o workspace vacío en herdr sin quitar el foco",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: OpenParams,
		async execute(_id, params) {
			const result = await openPanel(client, params, { env, cwd, owned });
			return { content: [{ type: "text", text: result.text }], details: { workspaceId: result.workspaceId, tabId: result.tabId, paneId: result.paneId, topology: result.topology, label: result.label } };
		},
	});

	pi.registerTool({
		name: "herdr_layout",
		label: "Herdr Layout",
		description:
			"Organiza herdr con UNA acción por llamada sobre los ids tal como los imprime herdr_status (pane w1:p2, tab w1:t2, workspace w1; un nombre de agente donde se espera un pane): " +
			"move (a un `tab` como split — en esa forma, `targetPane` + `direction` + `ratio` dicen junto a qué pane y cómo —, o a un `newTab` de una `workspace`; las dos formas a la vez: error), swap (con el vecino en `direction`, o con `targetPane`), " +
			"resize (`direction`, `amount`), zoom (`mode` on|off|toggle), split (pane nuevo a la `direction` de `pane`), rename y focus (de un pane, un tab o una workspace). " +
			"Un comando herdr por acción, respuesta de una línea con los ids resultantes (un move entre workspaces renumera el pane: la línea dice el nuevo y el anterior; " +
			"si el move vacía un tab, herdr lo cierra y la línea lo dice). Un id de otro tipo o inexistente → el motivo del servidor más los ids válidos del tipo esperado. " +
			"Nunca cierra, reinicia ni interrumpe nada (para cerrar, herdr_close); el zoom sí pone el foco en el pane (así funciona en herdr). Fuera de herdr: sin herdr.",
		promptSnippet: "mover, intercambiar, redimensionar, zoom, partir, renombrar o enfocar paneles, tabs y workspaces de herdr",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: LayoutParams,
		async execute(_id, params) {
			const result = await layout(client, params, { env });
			return { content: [{ type: "text", text: result.text }], details: { action: result.action } };
		},
	});

	pi.registerTool({
		name: "herdr_launch",
		label: "Herdr Launch",
		description:
			"Lanza un agente en herdr en UNA llamada y vuelve enseguida: no espera nada, no lo cierra luego, no persiste nada. " +
			"Sin encargo (ni task ni taskRef) el agente arranca idle. Default: workspace nueva con label = nombre del agente (slug de la task; sin task, pi); también tab o pane (split a la derecha del tuyo). " +
			"Devuelve sus ids (name, paneId, tabId, workspaceId, cwd) y `blocked`: true cuando herdr rechazó el encargo con agent_blocked — nada se envió y el agente se queda, esperando a un humano en su panel. Si un paso falla, se deshace lo creado y el error nombra el paso y el motivo de herdr. " +
			"Cómo arranca el pi hijo se controla con skills, extensions, contextFiles, appendSystemPrompt y tier/model/thinking (con kind ≠ pi son error; tiers builtin solamente) y con worktree/setupCommand. " +
			"Con worktree (por defecto si cwd está en un repo git): worktree:true crea el worktree, corre el setup (setupCommand, lockfile o \"none\") ANTES de arrancar y su cwd es el worktree; la topology se ignora. " +
			"Lo lanzado queda en memoria de esta sesión: herdr_close lo cierra por nombre sin force y herdr_status lo marca (lanzado por esta sesión). " +
			"#92: con encargo, el watcher de la extensión te avisa en cuanto asienta (SETTLED <estado> <nombre> <panel> + sus últimas líneas), y también con BLOCKED, GONE o TIMEOUT — no hace falta que esperes con un job; `timeout` pone reloj, `close` cierra al asentar limpio.",
		promptSnippet: "lanzar un agente en herdr sin esperar (workspace propia, sin encargo si quieres)",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: LaunchParams,
		async execute(_id, params) {
			const result = await launch(client, params, { env, cwd, agentDir, selfExtension, launches, git: { run: git } });
			// #92: the timer runs only while there is something to watch (started here, never at session_start).
			if (launches.live().some((rec) => rec.watch && rec.prompted)) armWatcher();
			return { content: [{ type: "text", text: result.text }], details: launchDetails(result) };
		},
	});

	pi.registerTool({
		name: "herdr_agent",
		label: "Herdr Agent",
		description:
			"Lanza un agente con un preset (D26) y vuelve enseguida, como herdr_launch: `preset` obligatorio — master, orchestrator, worker, reviewer o scratch, o uno del fichero del usuario ~/.pi/agent/herdr-tools/presets.json (leído en cada llamada: sin reload; uno desconocido es error con los disponibles y no se lanza nada). " +
			"El preset fija extensions y skills (listas cerradas; scratch hereda el perfil completo), contextFiles, model/thinking y un system prompt corto, y los defaults de worktree, topology, label y timeout; lo que pases explícito (worktree, timeout) gana. " +
			"Sin encargo (ni task ni taskRef) el agente arranca idle. cwd y name como en herdr_launch; el resultado es el de herdr_launch (ids, blocked, rollback) y lo lanzado queda en memoria de esta sesión: herdr_close lo cierra por nombre sin force.",
		promptSnippet: "lanzar un agente con un preset (master, orchestrator, worker, reviewer, scratch) sin esperar",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: AgentParams,
		async execute(_id, params) {
			const result = await agent(client, params, { env, cwd, agentDir, selfExtension, launches, git: { run: git }, presetsDir });
			// #92: the timer runs only while there is something to watch (started here, never at session_start).
			if (launches.live().some((rec) => rec.watch && rec.prompted)) armWatcher();
			return { content: [{ type: "text", text: result.text }], details: launchDetails(result) };
		},
	});

	pi.registerTool({
		name: "herdr_delegate",
		label: "Herdr Delegate",
		description:
			"Encargos de una sola vez, en lote: por cada item lanza un agente (como herdr_launch, SIN enviar nada) y arranca su job de asentamiento con la tool `monitor` de pi-monitor — el job es el único que envía el encargo (D3), espera a que asiente, imprime el protocolo (SETTLED <estado> <nombre> <panel> <tab> <seq>, sus últimas líneas limpias, CLOSED <tab | panel>) y cierra lo que lanzó: la tab, o solo el panel cuando fue un split del tuyo. " +
			"Con keep:true no cierra: imprime KEPT y avisa de cada ronda (SETTLED, líneas, KEPT) — el siguiente turno con herdr_send, ciérralo con herdr_close; GONE termina el job. timeoutMinutes es el reloj del job: al agotarse, TIMEOUT <nombre> <panel> <tab> con sus líneas y lo lanzado cerrado (exit 4). Si el agente desaparece mientras el job espera: GONE, exit 3. Un monitor_stop mata el job y su hijo herdr (nada se fuga) pero deja la tab y el agente: los cierra herdr_close. " +
			"Los items van en orden, uno cada vez e independientes: un item que falla se deshace solo (rollback de herdr_launch) y no detiene a los demás. Devuelve una entrada por item: { index, name, paneId, tabId, taskId } o { index, error }; el aviso de cada job llega como mensaje cuando asienta, no dentro de esta llamada (R-60e). El job corre sin notifyOn ni untilExit (#86): cada línea del protocolo es un evento (lotes de 2 s) y el aviso final lleva las últimas 15 líneas que la vigilancia vio — un asentamiento largo conserva en él el final de la respuesta y CLOSED (pi-monitor ≥ aa0f9d5). Cada línea del protocolo (SETTLED, TIMEOUT, …) llega como evento propio — el job espera 2,5 s tras imprimirla, pasado el lote de 2 s — y el aviso final lleva las últimas 15 líneas: con una respuesta larga, su comienzo está en el log del job (herdr_read), no en un aviso. " +
			"Sin pi-monitor cargado no se lanza nada: cada entrada trae la línea de instalación y la receta (README). Requiere la extensión pi-monitor (pi install git:github.com/kcurtet/pi-monitor).",
		promptSnippet: "delegar encargos de una sola vez a varios agentes y recibir su salida al asentar (lote, en orden)",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: DelegateParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			// The seam (#60): pi-monitor's `monitor` tool, when this pi loaded it; the nested call goes through pi's own validation and hooks.
			const seam = monitorSeam(ctx);
			const result = await delegate({ client, args: params, env: { env, cwd, agentDir, selfExtension, launches, git: { run: git } }, seam, opts: { herdrBin: env.HERDR_BIN_PATH } });
			return { content: [{ type: "text", text: result.text }], details: { entries: result.entries } };
		},
	});

	pi.registerTool({
		name: "herdr_run",
		label: "Herdr Run",
		description:
			"Ejecuta un comando en un panel de herdr (uno dado con `pane`, que debe existir y no se cierra; u otro nuevo, un split a la derecha del panel de esta sesión, que se cierra solo al terminar salvo `keep:true`). " +
			"Sin `waitOutput`: lo teclea con enter y vuelve enseguida (fire-and-forget; el pane propio queda abierto, ciérralo con herdr_close). " +
			"Con `waitOutput` (exactamente uno de `match` = substring o `regex`): espera hasta `timeoutMs` (default 600000) a que una línea de su salida coincida y devuelve la línea y las últimas `lines` limpias (default 40). " +
			"Si se agota el tiempo NO es un error: la respuesta dice TIMEOUT, cuánto esperó y la salida hasta ese momento (el comando puede seguir corriendo). " +
			"Ojo (verificado en real): la línea del comando tecleado (`❯ echo FIN`) también es salida reciente — un `match` que aparezca en el propio comando coincide al instante; usa una regex anclada (`^FIN$`) o un texto que no esté en el comando. " +
			"Valida todo antes de teclear nada (comando vacío, match+regex a la vez, regex inválida, pane inexistente con los paneles disponibles).",
		promptSnippet: "ejecutar un comando en un panel de herdr y (opcionalmente) esperar una línea de su salida",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: RunParams,
		async execute(_id, params) {
			const result = await runCommand(client, params, { env, cwd, owned });
			return {
				content: [{ type: "text", text: result.text }],
				details: { paneId: result.paneId, own: result.own, closed: result.closed, timedOut: result.timedOut, waitedMs: result.waitedMs, matchedLine: result.matchedLine },
			};
		},
	});

	pi.registerTool({
		name: "herdr_keys",
		label: "Herdr Keys",
		description:
			"Envía pulsaciones de tecla a un panel (por pane_id w1:p2) o a un agente (por nombre): `keys` en la sintaxis de herdr — nombres (enter, esc, up, down, tab, backspace, space, f1…), un carácter (h, 7, +) o mod+…+base (ctrl+c, shift+tab, alt+x, C-c). " +
			"SIN guiones: `ctrl-c` no vale, es `ctrl+c`; home/end/insert/delete/pageup no existen. Para texto o comandos usa herdr_run. " +
			"Una tecla inválida o un objetivo inexistente es error con la lista de teclas o paneles válidos; tu propio panel es error.",
		promptSnippet: "enviar teclas (enter, esc, ctrl+c, flechas…) a un panel o agente de herdr",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: KeysParams,
		async execute(_id, params) {
			const text = await sendKeys(client, params, { env });
			return { content: [{ type: "text", text }], details: { target: params.target, keys: params.keys } };
		},
	});

	pi.registerTool({
		name: "herdr_send",
		label: "Herdr Send",
		description:
			"Deja un mensaje a otro agente de herdr, SIN esperar respuesta: el texto se teclea en su panel con la trama `[Mensaje de <tú> <tu pane>]` delante. " +
			"`to` = nombre de agente o pane_id (w1:p2), tal como salen en herdr_status; si no existe, el error lista los agentes. " +
			"El estado del receptor se verifica antes de teclear: idle|done → turno nuevo; working → steering (lo procesa al terminar la tool call en curso, dentro de ese mismo turno — verificado en vivo: sustituye la consigna que ese turno aún tenía pendiente). " +
			"blocked o arrancando → `queued`: un job de pi-monitor (taskId en la respuesta) espera su primer working o su idle|done y teclea el mensaje entonces (steering, o turno nuevo); su aviso al asentar dirá `DELIVERED <r> <estado>`, `REJECTED agent_blocked <r>` (se puso blocked antes: nada tecleado, no reencola — tú decides) o `GONE <r> <pane>`. " +
			"`interrupt: true` SOLO actúa si el receptor está verificado working: un job deja el mensaje en su editor (sin enter) y envía `esc` (aborta la tool call en curso): el mensaje queda en el editor del receptor; 5 s de gracia, espera su settle y le envía `enter` solo con el receptor verificado idle|done → lo procesa como turno nuevo. A un receptor idle/done/blocked jamás se le envía esc. " +
			"Su aviso al asentar dirá `INTERRUPTED <r> <estado>` o `INTERRUPT_FAILED <r> — <paso>` (si el mensaje sigue en su editor, lo dice: un `enter` con herdr_keys lo envía), o `DELIVERED <r> <estado>` si el receptor ya había asentado cuando arrancó el job (lo verifica de nuevo: con idle|done el mensaje va como turno nuevo, sin esc). " +
			"Trade-off del enter: si un humano había dejado texto tecleado en el editor del receptor, se envía junto con el mensaje. " +
			"Sin pi-monitor (sin tool `monitor`): la forma inmediata funciona igual; `queued` e `interrupt` responden una línea con el comando de instalación y la receta (nada se arranca). " +
			"No es RPC: el otro decide qué hace con el mensaje.",
		promptSnippet: "dejar un mensaje a otro agente de herdr sin esperar respuesta",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: SendParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const result = await send(client, params, { env, seam: monitorSeam(ctx), herdrBin: env.HERDR_BIN_PATH });
			return { content: [{ type: "text", text: result.text }], details: { to: params.to, outcome: result.outcome, target: result.target, paneId: result.paneId, sent: result.sent, ...(result.taskId !== undefined ? { taskId: result.taskId } : {}) } };
		},
	});

	pi.registerTool({
		name: "herdr_ask",
		label: "Herdr Ask",
		description:
			"Pregunta a otro agente de herdr y devuelve su respuesta: la pregunta se teclea en su panel con la trama `[Pregunta de <tú> <tu pane> — responde brevemente ahora; tu respuesta se entrega a <tú>]` delante. " +
			"`to` = nombre de agente o pane_id (w1:p2), tal como salen en herdr_status; si no existe, el error lista los agentes. " +
			"NO es RPC: la respuesta es el último turno del otro, aproximado por sus últimas `lines` líneas limpias tras el eco de la pregunta (puede incluir su razonamiento); si el eco no aparece en la lectura o no hay nada tras él, la salida lo avisa con ⚠ (puede ser el turno anterior, o una respuesta aún sin pintar). " +
			"Receptor idle|done → prompt con espera server-side; working → la pregunta entra como steering y se responde en su próximo asentamiento (verificado: sustituye la consigna pendiente de ese turno). " +
			"Resultados: la respuesta; `blocked` (se bloqueó esperando a un humano: sus últimas líneas); `timeout` (`timeoutMs`, corta cualquier interbloqueo: estado actual y últimas líneas; la pregunta sigue en su turno). " +
			"Si YA está blocked → error inmediato, sin cola. Dos preguntas al mismo receptor se aceptan ambas (la segunda entra como steering detrás de la primera).",
		promptSnippet: "preguntar a otro agente de herdr y recibir su respuesta",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		parameters: AskParams,
		async execute(_id, params) {
			const result = await ask(client, params, { env });
			return { content: [{ type: "text", text: result.text }], details: { to: params.to, outcome: result.outcome, target: result.target, paneId: result.paneId, state: result.state, answer: result.answer, ...(result.echoFound !== undefined ? { echoFound: result.echoFound } : {}) } };
		},
	});

	pi.registerTool({
		name: "herdr_watch",
		label: "Herdr Watch",
		description:
			"Suscripción no bloqueante sobre UN agente o UN panel de herdr, como un job de pi-monitor (tool `monitor`): la llamada vuelve enseguida con el `taskId` y el aviso te llega como mensaje que dispara tu turno. " +
			"Agente (`agent`: nombre o pane_id con agente, tal como salen en herdr_status): si ya está idle|done|blocked → aviso en el acto `IDLE <nombre> <estado>` (nunca se fabrica un settle); si está working → `SETTLED <estado> <nombre> <panel> <seq>` + sus últimas `lines` líneas limpias cuando asienta (blocked cuenta como settle). Con `keep:true` espera el siguiente turno sea cual sea el estado y te avisa en cada settle. " +
			"Panel (`pane`: pane_id con un shell), predicado por defecto «su comando terminó»: sondea `pane process-info` cada 2 s hasta que el shell vuelve a ser el foreground → `DONE <panel>` + sus últimas líneas limpias; si ya estaba en el prompt → `IDLE <panel>` en el acto; con `keep:true`, tras cada DONE vuelve a esperar. Límite conocido: un comando que no hace fork (builtin, source, read) deja el shell en el foreground → usa match/regex. " +
			"Con `match` o `regex` (solo pane, sin keep): `pane wait-output` con la semántica de herdr_run (la línea del comando tecleado también es salida; ancla con ^…$) → `MATCH <panel> <línea>` + últimas líneas; para otra línea, vuelve a llamar. " +
			"Un objetivo por llamada. Si no existe al llamar → error en el acto con lo disponible y no se arranca nada; si desaparece después → `GONE`. Nunca mata, cierra ni interrumpe nada; sin timeout: para con `monitor_stop <taskId>` (TTL 7 días). Sin pi-monitor cargado no se arranca nada: una línea con la instalación y la receta (README).",
		promptSnippet: "que te avisen cuando asiente un agente de herdr, o cuando termine el comando de un panel / saque una línea (sin bloquear)",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: WatchParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			// #62: the subscription is a job; the notice (protocol line + the target's last clean lines) arrives as a message.
			const result = await watchJob({ client, args: params, seam: monitorSeam(ctx), opts: { herdrBin: env.HERDR_BIN_PATH, env } });
			const { text, ...identity } = result;
			return { content: [{ type: "text", text }], details: identity };
		},
	});
}
