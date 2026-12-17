/**
 * pi-dispatch — dispatch de agentes visibles (backend herdr; local llega en 010)
 *
 * Una llamada dispatch = tab + agente + prompt + vigilancia + cierre.
 * Eventos (blocked/settled/gone) llegan como mensajes que disparan turno.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { localRun, resolveBackend, safeAgentStatus } from "./src/herdr.ts";
import {
	dispatch,
	dispatchReport,
	herdrWaitSpawn,
	listDispatches,
	promptAgent,
	readAgent,
	type DispatchDeps,
	type DispatchResult,
} from "./src/dispatch.ts";
import { makeSettleHandler, trackedSettle, type EmitFn } from "./src/settle.ts";
import { cleanupWorktree } from "./src/worktree.ts";
import { armWatcher } from "./src/watch.ts";
import {
	Registry,
	reconcile,
	shutdownCleanup,
	stopDispatch,
} from "./src/registry.ts";
import type { WatchHandle } from "./src/watch.ts";
import { defaultResourceDirs, listExtNames, listSkillNames } from "./src/resources.ts";
import { loadConfigWithFallback, saveDefaults, BUILTIN } from "./src/config.ts";
import { makeDispatchCommand } from "./src/command.ts";
import { formatByProject, groupByProject, listGlobal, listWorkspaces, scopeFrom, Watches } from "./src/global.ts";
import { DagrRecorder, NO_DAGR, stateDirOf, type DagrHook } from "./src/dagr.ts";
import { composeFrom, findRoot, fsComposeIO } from "./src/dagrcompose.ts";
import { Board, isEventKind, type BoardUi } from "./src/board.ts";
import { basename, join } from "node:path";

/** Niveles de `pi --thinking` (tiers.ts es la única fuente; aquí solo para el schema). */
const THINKING_LITERALS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const DispatchParams = Type.Object(
	{
		task: Type.Optional(
			Type.String({
				description:
					"Encargo para el agente (obligatorio salvo que pases taskRef). Sigue docs/TASK-TEMPLATE.md: objetivo en una frase · fuente de verdad a leer ANTES de improvisar (spec/precedente con path) · inspección previa del material · muestra antes del lote (GO/no-GO) · criterio de éxito verificable (comando + salida esperada) · formato de salida · time-box · reglas duras · ante una decisión no prevista: parar y reportar.",
			}),
		),
		taskRef: Type.Optional(
			Type.String({
				description:
					"Path a un fichero con el encargo reutilizable (p.ej. ~/dev/clipping/dispatch/fabrica-clips.md): su contenido ES el encargo. Si también pasas task, va después como «notas de esta vez». Relativo al cwd de esta sesión. Error claro si no existe o está vacío.",
			}),
		),
		name: Type.Optional(Type.String({ description: "Nombre del agente herdr (^[a-z][a-z0-9_-]{0,31}$). Default: slug de la task." })),
		cwd: Type.Optional(Type.String({ description: "Directorio donde arranca el agente. Default: cwd de esta sesión." })),
		topology: Type.Optional(Type.Union([Type.Literal("tab"), Type.Literal("pane"), Type.Literal("workspace")], { description: "Default tab (misma workspace). pane = split a la derecha; workspace = nueva con label = name." })),
		kind: Type.Optional(Type.String({ description: "Kind de agente herdr (pi|claude|codex|gemini|cursor|...). Default pi." })),
		worktree: Type.Optional(Type.Boolean({ description: "Crear worktree aislado (rama hd/<name>, dir hermano .hd-worktrees/<name>) y arrancar el agente allí. Cleanup conservador al cerrar." })),
		setupCommand: Type.Optional(Type.String({ description: "Preparación del worktree (solo con worktree:true): omitido/\"auto\" = detectar por lockfile (pnpm>bun>yarn>npm); \"none\" = sin setup; literal = bash -c <cmd> en el worktree (10 min máx). Corre antes del agente; si falla, el dispatch se aborta con rollback conservador." })),
		keepOpen: Type.Optional(Type.Boolean({ description: "No auto-cerrar al settle: el pane queda para más rondas (dispatch_prompt/dispatch_stop). Default false." })),
		skills: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String())], { description: "Skills del agente despachado: false (default) = ninguna (--no-skills); true = herencia nativa completa; [lista] = solo esas (nombres o paths, resueltos antes de crear nada)." })),
		extensions: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String())], { description: "Extensiones del agente despachado: false (default) = ninguna (--no-extensions, salvo la integración de estado de herdr); true = herencia nativa; [lista] = solo esas (nombres instalados, paths o builtin:<name>)." })),
		contextFiles: Type.Optional(Type.Boolean({ description: "Context files (AGENTS.md/CLAUDE.md) del agente: false (default) = --no-context-files (system prompt base de pi, sin AGENTS.md global ni del repo — la task debe llevar el contexto); true = discovery nativo de pi (hereda también el AGENTS.md global). Solo kind pi." })),
		appendSystemPrompt: Type.Optional(Type.String({ description: "Añade al system prompt del agente un texto o el contenido de un fichero (--append-system-prompt; pi lee el path si existe, el resto es literal). Reemplaza el discovery de APPEND_SYSTEM.md. Solo kind pi." })),
		tier: Type.Optional(
			Type.Union([Type.Literal("frontier"), Type.Literal("standard"), Type.Literal("fast")], {
				description:
					"Nivel del agente (solo kind pi). frontier = arquitectura, autopsia, research complejo: el modelo más capaz con thinking alto. standard = ejecución con judgment: el modelo por defecto de pi y su thinking por defecto (≈ sin tier). fast = tareas mecánicas (parsear, extraer, correr scripts conocidos): modelo barato/rápido con thinking bajo. Cada tier resuelve model+thinking desde config (`tiers` en pi-dispatch.json, p.ej. tiers.fast.model); sin modelo configurado, frontier/fast usan el modelo por defecto y solo cambian el thinking (high/low). Si pasas también `model` o `thinking`, los explícitos ganan campo a campo.",
			}),
		),
		model: Type.Optional(
			Type.String({
				description:
					"Modelo explícito del agente (solo kind pi): patrón provider/id tal cual lo acepta `pi --model` (p.ej. zai/glm-5.4, openai/gpt-6-sol). Gana al modelo del `tier`. Debe salir en `pi --list-models` con credenciales: si no existe, pi arranca igual y falla en la primera petición.",
			}),
		),
		thinking: Type.Optional(
			Type.Union(THINKING_LITERALS.map((l) => Type.Literal(l)), {
				description:
					"Nivel de razonamiento (solo kind pi), igual que `pi --thinking`. Gana al thinking del `tier`; pi lo recorta a lo que soporte el modelo (xhigh/max solo si el modelo los ofrece).",
			}),
		),
	},
	{ $id: "DispatchParams" },
);

const PromptParams = Type.Object(
	{
		agent: Type.String({ description: "Nombre del agente (despacho vivo de esta sesión)." }),
		text: Type.String({ description: "Prompt para la siguiente ronda." }),
		interrupt: Type.Optional(
			Type.Boolean({
				description:
				"true: además de encolar el texto como steering, si el agente está working se envía esc a su pane (abort del tool call en curso; pi: app.interrupt) para que el steering arranque ya. Jamás ctrl+c (en pi borra el input o mata al agente). Tras un esc con éxito, un settle sin recovery NO cierra el despacho (evento interrupted + tu decisión). Default false.",
			}),
		),
	},
	{ $id: "DispatchPromptParams" },
);

const ReadParams = Type.Object(
	{
		agent: Type.String({ description: "Nombre del agente." }),
		lines: Type.Optional(Type.Number({ description: "Últimas N líneas (default 200)." })),
	},
	{ $id: "DispatchReadParams" },
);

const WatchParams = Type.Object(
	{
		agent: Type.String({ description: "Agente a vigilar: nombre o pane_id (p.ej. w1D:p1), tal como sale en dispatch_agents." }),
		keep: Type.Optional(Type.Boolean({ description: "Seguir vigilando tras el primer 'terminado' (avisar cada ronda). Default false: un aviso y fin." })),
		label: Type.Optional(Type.String({ description: "Cómo llamarlo en los avisos (p.ej. 'el agente de screeps'). Default: kind + carpeta." })),
	},
	{ $id: "DispatchWatchParams" },
);

const UnwatchParams = Type.Object(
	{ agent: Type.String({ description: "Agente vigilado (nombre o pane_id)." }) },
	{ $id: "DispatchUnwatchParams" },
);

/** Label del workspace de la sesión para el dir del run dagr (fallback: id/default). */
async function workspaceLabelOf(run: typeof localRun): Promise<string> {
	const wsId = process.env.HERDR_WORKSPACE_ID;
	if (!wsId) return "default";
	try {
		const wss = await listWorkspaces(run);
		return wss.find((w) => w.workspace_id === wsId)?.label || wsId;
	} catch {
		return wsId;
	}
}

const StopParams = Type.Object(
	{
		agent: Type.String({ description: "Nombre del despacho a abandonar." }),
	},
	{ $id: "DispatchStopParams" },
);

export default function dispatchExtension(pi: ExtensionAPI, inject?: Partial<DispatchDeps>) {
	const registry = new Registry(pi);
	const watchers = new Map<string, WatchHandle>();
	// spec 009 D3: escrituras SIEMPRE a pi-dispatch.json; lectura con fallback
	// del legacy pi-herdr.json (solo si el nuevo no existe)
	const configDir = join(
		process.env.PI_HOME ?? join(process.env.HOME ?? "/home/user", ".pi", "agent"),
		"extensions-config",
	);
	const configPath = join(configDir, "pi-dispatch.json");
	const legacyConfigPath = join(configDir, "pi-herdr.json");
	const loadConfig = () => loadConfigWithFallback(configPath, legacyConfigPath);

	const emit: EmitFn = (content, details) => {
		pi.sendMessage({ customType: "dispatch-event", content, display: true, details }, { triggerTurn: true });
		// spec 007 D1: el board cuelga del embudo único de eventos — consumidor
		// pasivo y no-throw (R14); isEventKind filtra kinds no reconocidos (el
		// cast ciego dejaba mutar displays con cualquier string) y los eventos
		// SIN agent (p.ej. re-arm) no lo tocan
		if (typeof details.agent === "string" && isEventKind(details.kind)) {
			board.onEvent(details.agent, details.kind, details.keepOpen === true);
		}
	};

	const resourceDirs = defaultResourceDirs(process.env);
	// spec 004 D1: scope por sesión (env), no por config compartida
	const scope = scopeFrom(process.env);

	// config ilegible/claves inválidas: aviso visible UNA vez al arrancar.
	// FUERA del cuerpo de la factory: los action methods (sendMessage) son
	// stubs que lanzan hasta bindCore() — llamarlo durante la carga tumba toda
	// la extensión si el config del usuario tiene warnings (rev issue #4, F1).
	pi.on("session_start", () => {
		const { warnings } = loadConfig();
		if (warnings.length === 0) return;
		pi.sendMessage({
			customType: "dispatch-config-warning",
			content: `pi-dispatch: ⚠ config con problemas (esas claves se ignoran): ${warnings.join(" · ")}`,
			display: true,
		});
	});

	const armTracked: typeof armWatcher = (wd, name, onEvent) => {
		const handle = armWatcher(wd, name, onEvent);
		watchers.set(name, handle);
		return handle;
	};

	// seam de tests (issue #9): overrides de deps inyectables — pi llama al default
	// export con un solo arg, así que en producción todo es real. `run` inyectado
	// fluye por todo el factory (dispatch, settle, stop, shutdown) para que la
	// inyección sea coherente; `registry` inyectado fluiría también a reconcile
	// (session_start) — hoy ningún test lo inyecta (rev #9, nit).
	// spec 005: hook del grabado dagr — delega en el recorder si session_start lo
	// activó; si no, NO_DAGR no-op (tools idénticas, A5). El objeto es estable
	// para que deps/settle/reconcise lo capturen antes del init.
	let recorder: DagrRecorder | undefined;
	const dagrBox: { inner: DagrHook } = { inner: NO_DAGR };
	const dagrHook: DagrHook = {
		reserve: (a) => dagrBox.inner.reserve(a),
		born: (o) => dagrBox.inner.born(o),
		release: (a) => dagrBox.inner.release(a),
		get childrenExempt() {
			return dagrBox.inner.childrenExempt;
		},
		prompt: (a, n) => dagrBox.inner.prompt(a, n),
		blocked: (a) => dagrBox.inner.blocked(a),
		settled: (a, s) => dagrBox.inner.settled(a, s),
		gone: (a, r) => dagrBox.inner.gone(a, r),
		canceled: (a, r) => dagrBox.inner.canceled(a, r),
		note: (a, d) => dagrBox.inner.note(a, d),
	};

	const run = inject?.run ?? localRun;
	// spec 009 D5: guard informativo para las tools herdr-only (scope global):
	// con backend efectivo local informan "requiere herdr" en vez de cascar.
	// NO se llama durante la carga: solo dentro de los execute de esas tools.
	const herdrOnly = (): string | undefined => {
		try {
			resolveBackend(process.env, deps.getConfig().backend ?? BUILTIN.backend);
			return undefined;
		} catch {
			return "pi-dispatch: esta tool requiere herdr: corre la sesión dentro de herdr (HERDR_ENV=1) o config backend herdr. El backend local llega con la spec 010.";
		}
	};
	// spec 007: board persistente de subagentes. El adaptador de status es
	// EXPLÍCITO (safeAgentStatus devuelve { status?, error? }): parcializarla
	// cruda rompería el reconcile del tick en silencio.
	const board = new Board({
		registry,
		status: async (agent) => (await safeAgentStatus(run, agent)).status,
	});
	const deps: DispatchDeps = {
		run,
		registry,
		cwd: process.cwd(),
		spawnWait: herdrWaitSpawn,
		arm: armTracked,
		settleFor: () => trackedSettle(makeSettleHandler({ run, registry, emit, cleanupWorktree, dagr: dagrHook }), watchers),
		resourceDirs,
		getConfig: () => loadConfig().defaults, // recargada por dispatch (R6)
		watchers, // issue #17: dispatch_prompt informa según vigilancia real del map
		dagr: dagrHook,
		board, // spec 007 R1: onDispatched justo tras registry.add
		...inject,
	};

	// spec 004: vigilancias de agentes ajenos (solo global). Informan, nunca cierran (D4).
	// spec 005 D1: los avisos SOBRE despachos propios alimentan el grafo (D0).
	const watches = new Watches({
		run,
		spawnWait: deps.spawnWait,
		emit: (content, details) =>
			pi.sendMessage({ customType: "dispatch-watch-event", content, display: true, details }, { triggerTurn: true }),
		onOwnEvent: (target, ev) => {
			const rec = registry.get(target) ?? registry.list().find((r) => r.paneId === target);
			if (!rec) return; // agente ajeno: el grafo no se contamina (v1)
			switch (ev.kind) {
				case "blocked":
					dagrHook.blocked(rec.agent);
					break;
				case "settled":
					dagrHook.settled(rec.agent, ev.state);
					break;
				case "gone":
					dagrHook.gone(rec.agent, ev.reason);
					break;
				case "stranded":
					dagrHook.note(rec.agent, `stranded — ${ev.reason}`);
					break;
			}
		},
	});

	pi.registerTool({
		name: "dispatch",
		label: "Dispatch",
		description:
			"Despacha un agente VISIBLE en herdr (default: tab nueva en la workspace actual) y devuelve al instante {agent, paneId, taskId}. " +
			"El resultado llega solo: eventos blocked/settled/gone llegan como mensajes que disparan turno en idle — no hagas polling ni duermas. " +
			"Al settle el tab se auto-cierra (salvo keepOpen); blocked NUNCA cierra (decisión humana en el pane). " +
			"Requiere correr dentro de herdr (HERDR_ENV=1). " +
			"Antes de despachar, revisa que el encargo tenga criterio de éxito verificable y time-box (docs/TASK-TEMPLATE.md); si faltan, complétalos tú — no es un gate, es lo que evita rondas extra. " +
			"Niveles de agente (solo kind pi): tier frontier = arquitectura/autopsia/research (el más capaz, thinking alto) · standard = ejecución con judgment (default) · fast = tareas mecánicas (parsear, extraer, correr scripts conocidos); `model`/`thinking` afinan un tier campo a campo.",
		promptSnippet: "despachar un agente visible en herdr y ser notificado del resultado",
		promptGuidelines: [
			"Una llamada basta: task con todo el contexto; el resto tiene defaults.",
			"Todo encargo no trivial lleva: objetivo, fuente de verdad con path, criterio de éxito verificable (comando + salida esperada), formato de salida y time-box; si aparece una decisión no prevista, el agente para y reporta. Encargos reutilizables → fichero + taskRef.",
			"Elige `tier` por la tarea: frontier para decidir/diseñar/investigar, standard para ejecutar, fast para lo mecánico. Sin tier = standard.",
			"No vigiles con monitor ni duermas: los eventos de settle llegan solos como mensajes.",
			"Tras settle, el resultado ya viene en el evento; usa dispatch_read solo si necesitas más salida.",
			"Para otra ronda con el mismo agente usa dispatch_prompt (requiere keepOpen o agente aún vivo).",
		],
		parameters: DispatchParams,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => {
			const result: DispatchResult = await dispatch(deps, params, process.env);
			return {
				content: [{ type: "text", text: dispatchReport(result) }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "dispatch_prompt",
		label: "Dispatch Prompt",
		description:
			"Envía otra ronda de prompt a un agente despachado y aún vivo de esta sesión. " +
			"Con interrupt:true, si el agente está working se interrumpe además el tool call en curso (esc) para que el steering encolado se procese ya: prompt+esc es una operación atómica.",
		parameters: PromptParams,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => {
			const text = await promptAgent(deps, params.agent, params.text, params.interrupt ?? false);
			return { content: [{ type: "text", text }], details: { agent: params.agent, interrupt: params.interrupt ?? false } };
		},
	});

	pi.registerTool({
		name: "dispatch_read",
		label: "Dispatch Read",
		description:
			scope === "global"
				? "Lee la salida terminal de CUALQUIER agente de herdr (nombre o pane_id como w1D:p1), despachado o no (recent-unwrapped)."
				: "Lee la salida terminal de un agente despachado (recent-unwrapped).",
		parameters: ReadParams,
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => {
			const text = await readAgent(deps, params.agent, params.lines);
			return { content: [{ type: "text", text }], details: { agent: params.agent } };
		},
	});

	pi.registerTool({
		name: "dispatch_stop",
		label: "Dispatch Stop",
		description: "Abandona un despacho ya: cierra su tab/pane/workspace y limpia su worktree (conservador).",
		parameters: StopParams,
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		execute: async (_id, params) => {
			const text = await stopDispatch({ run, registry, cleanupWorktree, watchers, dagr: dagrHook }, params.agent);
			board.refresh(); // spec 007: la línea del cerrado sale del widget ya
			return { content: [{ type: "text", text }], details: { agent: params.agent } };
		},
	});

	pi.registerTool({
		name: "dispatch_agents",
		label: "Dispatch Agents",
		description:
			scope === "global"
				? "Lista los despachos de esta sesión Y todos los agentes de herdr agrupados por proyecto (workspace): orquestador de cada uno, sus trabajadores y lo bloqueado primero, con objetivo (nombre o pane_id), estado, cwd y título."
				: "Lista los despachos de esta sesión (agente, estado, topología, worktree).",
		parameters: Type.Object({}, { $id: "DispatchAgentsParams" }),
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		execute: async () => {
			let text = listDispatches(deps);
			if (scope === "global") {
				const guard = herdrOnly();
				if (guard) return { content: [{ type: "text", text: guard }], details: { count: registry.list().length, scope } };
				const [agents, workspaces] = await Promise.all([listGlobal(run), listWorkspaces(run)]);
				const projects = groupByProject(agents, workspaces, process.env.HERDR_PANE_ID);
				text += `\n\nAgentes de herdr por proyecto (orquestador = sin nombre, lo lanzó la persona; trabajadores = con nombre):\n${formatByProject(projects)}`;
				const watched = watches.list();
				if (watched.length > 0) text += `\n\nVigilando: ${watched.join(", ")}`;
			}
			return { content: [{ type: "text", text }], details: { count: registry.list().length, scope } };
		},
	});

	if (scope === "global") {
		pi.registerTool({
			name: "dispatch_watch",
			label: "Dispatch Watch",
			description:
				"Vigila un agente de herdr que NO despachaste (nombre o pane_id) y avisa como mensaje cuando termine, se bloquee o desaparezca. " +
				"No lo cierra ni lo toca. Un aviso por defecto (keep:true = cada ronda).",
			promptSnippet: "vigilar un agente ajeno de herdr y ser avisado cuando termine o se bloquee",
			promptGuidelines: [
				"Úsalo cuando te pidan 'avísame cuando termine X'. No hagas polling ni duermas: el aviso llega solo.",
				"El objetivo es el nombre o el pane_id que muestra dispatch_agents.",
			],
			parameters: WatchParams,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
			execute: async (_id, params) => {
				const guard = herdrOnly();
				if (guard) return { content: [{ type: "text", text: guard }], details: { agent: params.agent } };
				const text = await watches.watch(params.agent, { keep: params.keep, label: params.label });
				return { content: [{ type: "text", text }], details: { agent: params.agent } };
			},
		});

		pi.registerTool({
			name: "dispatch_unwatch",
			label: "Dispatch Unwatch",
			description: "Deja de vigilar un agente (dispatch_watch).",
			parameters: UnwatchParams,
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
			execute: async (_id, params) => {
				const guard = herdrOnly();
				if (guard) return { content: [{ type: "text", text: guard }], details: { agent: params.agent } };
				const text = watches.unwatch(params.agent);
				return { content: [{ type: "text", text }], details: { agent: params.agent } };
			},
		});
	}

	// Resume/crash: reconstruir desde la rama activa y reconciliar contra herdr
	// spec 005: ANTES de reconcile, el recorder dagr (si toca) — así los gone de
	// reconcile quedan grabados. Init jamás rompe la sesión (catch-all).
	pi.on("session_start", async (_event, ctx) => {
		try {
			const { dagr } = loadConfig();
			if (dagr.enabled && process.env.HERDR_ENV === "1") {
				let sessionId: string | undefined;
				try {
					sessionId = ctx?.sessionManager?.getSessionId?.();
				} catch {
					sessionId = undefined;
				}
				sessionId ??= process.env.PI_SESSION_ID;
				if (sessionId) {
					const stateDir = process.env.PI_HERDR_DAGR_STATE_DIR ?? stateDirOf(process.env.HOME ?? "/home/user");
					const label = await workspaceLabelOf(run);
					recorder = await DagrRecorder.init({
						sessionId,
						workspaceLabel: label,
						cwdTitle: basename(process.cwd()),
						env: process.env,
						children: dagr.children,
						deps: {
							stateDir,
							// spec 005 D4: tras cada write, composed DE SU RAÍZ (el hijo
							// regenera el composed de la raíz — árbol siempre fresco)
							compose: async (rp): Promise<string | undefined> => {
								const io = fsComposeIO(stateDir);
								const root = await findRoot(io, rp);
								return root ? await composeFrom(io, root) : undefined;
							},
						},
					});
					dagrBox.inner = recorder;
				}
			}
		} catch {
			// el grafo jamás tumba la sesión (restricción spec 005)
		}
		const liveRestored: string[] = [];
		try {
			const branch = ctx.sessionManager.getBranch() as unknown[];
			const restored = Registry.fromEntries(branch);
			for (const rec of restored.list()) {
				registry.adopt(rec);
				if (rec.status === "live") liveRestored.push(rec.agent);
			}
			if (restored.list().length > 0) {
				const reArmed = await reconcile({ ...deps, emit, cleanupWorktree, dagr: dagrHook });
				if (reArmed.length > 0) {
					emit(`pi-dispatch: vigilancia re-armada tras resume para ${reArmed.join(", ")}`, {
						customType: "dispatch-event",
						reArmed,
					});
				}
			}
		} catch (err) {
			// Sesión sin herdr vivo (getBranch lanza) o sin entries live restaurados:
			// nada que re-armar → silencio. PERO si ya adoptamos records live, tragar
			// el fallo los dejaría vivos sin watcher NI evento, invisibles para siempre
			// (I4, issue #13): warning visible, sin triggerTurn (sendMessage es legal
			// aquí — handler de evento, no cuerpo de la factory; rev issues #7/#4).
			if (liveRestored.length > 0) {
				pi.sendMessage({
					customType: "dispatch-reconcile-warning",
					content: `pi-dispatch: ⚠ no se pudo re-armar la vigilancia tras resume: ${(err as Error).message}. ${liveRestored.join(", ")} queda(n) live sin watcher: están en dispatch_agents — ciérralos con dispatch_stop si ya no importan, o re-despacha.`,
					display: true,
				});
			}
		}
		// spec 007 D7: SOLO TUI — el guard de modo vive aquí (call-site), jamás
		// hasUI (RPC lo encendería por accidente). INCONDICIONAL: sesiones frescas
		// sin entries también arrancan el board; un fallo de reconcile no lo salta.
		// D6: enabled inicial del fichero (defaults es el PARTIAL crudo: sin clave
		// en disco es undefined → builtin); los cambios viajan por onBoardChange.
		board.setEnabled((loadConfig().defaults.board ?? BUILTIN.board) === "on");
		board.start(ctx?.mode === "tui" ? (ctx?.ui as BoardUi | undefined) : undefined);
		void board.tick(); // D4: tick inmediato fija el estado real de los restaurados
	});

	pi.on("session_shutdown", async () => {
		board.dispose(); // spec 007 R12: timer off + widget limpio, junto al cleanup
		watches.stopAll(); // spec 004 A6
		await shutdownCleanup({ run, registry, cleanupWorktree, dagr: dagrHook });
		await recorder?.flush(); // spec 005: drena la cola de writes del grafo
	});

	// /dispatch — defaults configurables (spec 002 D6)
	const cmd = makeDispatchCommand({
		configPath,
		load: loadConfig,
		save: (d) => saveDefaults(configPath, d),
		skillNames: () => listSkillNames(resourceDirs),
		extNames: () => listExtNames(resourceDirs),
		kinds: ["pi", "claude", "codex", "gemini", "cursor"],
		// spec 007 D6/R10: config board on|off surte en la sesión viva
		onBoardChange: (v) => board.setEnabled(v === "on"),
	});
	pi.registerCommand("dispatch", {
		description: "Defaults de dispatch: /dispatch [config <key> <valor> | reset [key]]",
		handler: async (args, ctx) => cmd.handler(args, ctx as unknown as Parameters<typeof cmd.handler>[1]),
		getArgumentCompletions: (argumentPrefix: string) => cmd.completions(argumentPrefix),
	});
}
