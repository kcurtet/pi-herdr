/**
 * Orquestación del dispatch: task → tab → agente → prompt → watcher.
 * Toda ejecución herdr pasa por la RunFn inyectada.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
	agentPrompt,
	agentRead,
	agentSendKeys,
	agentStart,
	resolveBackend,
	safeAgentStatus,
	closeTarget,
	paneSplitRight,
	tabCreate,
	workspaceCreate,
	type RunFn,
} from "./herdr.ts";
import { liveNames, resolveName, withSuffix } from "./slug.ts";
import { firstLine } from "./dagrdoc.ts";
import { armWatcher, type WaitPhase, type WatchHandle } from "./watch.ts";
import { Registry, type DispatchRecord } from "./registry.ts";
import { createWorktree, resolveRepoRoot, rollbackNote, type WorktreeRef } from "./worktree.ts";
import { detectSetupCommand, LOCKFILE_COMMANDS, parseSetupMode, runSetup } from "./setup.ts";
import { type ResourceDirs } from "./resources.ts";
import { buildPiArgs } from "./piargs.ts";
import { mergeInput, type DispatchDefaults } from "./config.ts";
import { BUILTIN_TIERS, mergeTiers, resolveTierSpec, type ThinkingLevel, type Tier } from "./tiers.ts";
import { effectiveTask } from "./taskref.ts";
import type { DagrHook } from "./dagr.ts";
import type { BoardEvents } from "./board.ts";

/** Umbral de presentación: desglosar la espera en cola del mutex solo si fue material. */
const QUEUED_NOTE_THRESHOLD_MS = 1_000;
import type { SettleHandler } from "./settle.ts";

// re-export por compatibilidad: consumers (y tests) históricamente importan
// el type desde dispatch; la definición canónica vive en settle.ts
export type { SettleHandler };

export interface DispatchInput {
	/** Texto del encargo; obligatorio salvo que venga `taskRef`. */
	task?: string;
	/** Path a un fichero de encargo reutilizable: su contenido ES el encargo;
	 * `task` (si viene) se añade después como «notas de esta vez». */
	taskRef?: string;
	name?: string;
	cwd?: string;
	topology?: "tab" | "pane" | "workspace";
	kind?: string;
	worktree?: boolean;
	setupCommand?: string;
	keepOpen?: boolean;
	skills?: boolean | string[];
	extensions?: boolean | string[];
	contextFiles?: boolean;
	appendSystemPrompt?: string;
	/** Nivel de agente: resuelve model/thinking desde config (tiers) + builtin. */
	tier?: Tier;
	/** Patrón `provider/id` para `pi --model`; gana al modelo del tier. */
	model?: string;
	/** Nivel para `pi --thinking`; gana al thinking del tier. */
	thinking?: ThinkingLevel;
}

export interface DispatchResult {
	agent: string;
	paneId: string;
	taskId: string;
	worktreePath?: string;
	/** Nota breve del setup corrido en el worktree (spec 003 D5). */
	setupNote?: string;
	/** El prompt inicial fue rechazado con agent_blocked (espera aprobación). */
	initialBlocked?: boolean;
}

export interface DispatchDeps {
	run: RunFn;
	registry: Registry;
	/** cwd por defecto cuando el input no lo trae (cwd de la sesión pi). */
	cwd: string;
	/** Spawn de `herdr agent wait` (seam de tests). */
	spawnWait: (name: string, phase?: WaitPhase) => ChildProcess;
	arm: typeof armWatcher;
	/** Handler de settle para el despacho (T5 inyecta el real). */
	settleFor: () => SettleHandler;
	/** Dirs de resolución de skills/extensiones (spec 002). */
	resourceDirs: ResourceDirs;
	/** Defaults persistidos, RECARGADOS en cada dispatch (spec 002 D7/R6). */
	getConfig: () => DispatchDefaults;
	/** Grabado del grafo dagr (spec 005); ausente = dagr off, tools idénticas. */
	dagr?: DagrHook;
	/** Map de watchers de la sesión (solo lectura, issue #17): dispatch_prompt
	 * informa según vigilancia REAL — un record live restaurado sin watcher
	 * (reconcile fallido, I4 rev #13) no debe oír "el watcher activo notificará".
	 * Ausente = asume vigilado (compat con seams de test sin wiring). */
	watchers?: ReadonlyMap<string, WatchHandle>;
	/** Board (spec 007): notifica el dispatch nada más registrar el record —
	 * onDispatched es no-throw (R14), así que el dispatch no lo protege. */
	board?: BoardEvents;
}

/** Evita pisar records del registry Y agentes vivos de herdr: sufijos -2..-99, error si agota. */
function avoidRegistry(name: string, registry: Registry, live: Set<string>): string {
	const taken = (n: string): boolean => registry.get(n) !== undefined || live.has(n);
	if (!taken(name)) return name;
	for (let i = 2; i <= 99; i++) {
		const cand = withSuffix(name, `-${i}`);
		if (!taken(cand)) return cand;
	}
	throw new Error(`pi-dispatch: sin nombre libre para "${name}" tras 98 colisiones — usa name explicito`);
}

/**
 * Args de `herdr agent wait` por fase (issue #7). Level-triggered: matchea al
 * instante si el estado actual ya está en el until-set.
 * - arm: working|blocked|done — confirmar arranque del turno; done/blocked
 *   cubren al agente ultra-rápido o bloqueado antes del armado.
 * - rearm: working|blocked — JAMÁS done/idle: instant-matchearía el estado
 *   recién reportado y floodearía eventos (finding 1, revisión #7).
 * - settle: sin --until (herdr matchea idle|done|blocked por defecto).
 */
export function waitArgs(name: string, phase: WaitPhase): string[] {
	if (phase === "arm") {
		return ["agent", "wait", name, "--until", "working", "--until", "blocked", "--until", "done"];
	}
	if (phase === "rearm") {
		return ["agent", "wait", name, "--until", "working", "--until", "blocked"];
	}
	if (phase === "rearmBlocked") {
		return ["agent", "wait", name, "--until", "working", "--until", "idle", "--until", "done"];
	}
	return ["agent", "wait", name];
}

/** spawnWait real: herdr agent wait <name> [args de fase], sin timeout (lo mata el watcher). */
export function herdrWaitSpawn(name: string, phase: WaitPhase = "settle"): ChildProcess {
	return spawn("herdr", waitArgs(name, phase), { stdio: ["ignore", "pipe", "pipe"] });
}

/** dispatch_prompt: segunda ronda sobre un agente vivo de esta sesión.
 * spec 006 D2/D3/D7: `interrupt: true` = prompt (steering encolado DENTRO de
 * pi) + esc al tool call en curso si — y solo si — el agente está working:
 * una sola operación atómica, en ese orden. blocked/idle|done NO reciben esc
 * (abort auto-infligido / diálogo humano delante). El fallo del esc NO lanza:
 * el prompt ya está dentro y ocultarlo tras un throw sería mentir (D7). */
export async function promptAgent(deps: DispatchDeps, name: string, text: string, interrupt = false): Promise<string> {
	const rec = deps.registry.get(name);
	if (!rec) {
		throw new Error(`pi-dispatch: despacho "${name}" no encontrado en esta sesión. Usa dispatch_agents para listar los vivos.`);
	}
	if (rec.status === "closed") {
		throw new Error(`pi-dispatch: "${name}" ya está cerrado. Lanza un dispatch nuevo para otra tarea.`);
	}
	const r = await agentPrompt(deps.run, { name, text });
	if (r === "blocked") {
		deps.dagr?.blocked(name);
		return `El agente ${name} está bloqueado esperando aprobación o input: decide en su pane (visible en herdr) y vuelve a promptear después.`;
	}
	deps.dagr?.prompt(name, text);
	// fases honestas (D7): el prompt YA está dentro; el interrupt es extra y
	// jamás lanza — sus fallos viajan en el texto de la respuesta
	let interruptNote = "";
	if (interrupt) {
		// D3: SOLO un working verificado se interrumpe — sin estado no hay esc
		// (enviarlo a ciegas podría abortar a un agente idle)
		const { status, error } = await safeAgentStatus(deps.run, name);
		if (error !== undefined) {
			interruptNote = ` No se pudo verificar el estado del agente (${error.message}): sin esc — solo un agente working verificado se interrumpe.`;
		}
		if (status === "working") {
			try {
				await agentSendKeys(deps.run, { name });
				rec.interruptGrace = true; // D5: esc con éxito → grace hasta el próximo settle
				interruptNote =
					" Agente working: esc enviado al pane (abort del tool call en curso); el steering encolado arranca la siguiente ronda al asentarse el abort." +
					" Ojo: si el agente asienta sin retomar la ronda, el despacho NO se cerrará solo — llegará un evento interrupted para que decidas (dispatch_prompt/dispatch_stop).";
			} catch (err) {
				interruptNote =
					` ⚠ El prompt SÍ quedó encolado, pero la interrupción falló: ${(err as Error).message}. ` +
					"El steering esperará a que el tool call acabe por sí solo; reintenta dispatch_prompt con interrupt:true si sigue colgado.";
			}
		} else if (status !== undefined) {
			interruptNote = ` El agente no estaba trabajando (${status}): sin esc — el prompt se procesa directamente.`;
		}
	}
	// issue #17: mensaje honesto según vigilancia real — membership en el map
	// equivale a watcher vivo (trackedSettle/stopDispatch sueltan los muertos)
	if (deps.watchers !== undefined && !deps.watchers.has(name)) {
		return `Prompt enviado a ${name}.${interruptNote} Ojo: este despacho está SIN watcher — el próximo settle NO llegará como evento; sigue su salida con dispatch_read y ciérralo con dispatch_stop.`;
	}
	return `Prompt enviado a ${name}.${interruptNote} El watcher activo notificará el próximo settle; no re-armes nada.`;
}

/** dispatch_read: salida del agente (recent-unwrapped). */
export async function readAgent(deps: DispatchDeps, name: string, lines?: number): Promise<string> {
	return agentRead(deps.run, { name, lines });
}

/** Content de dispatch: estado del despacho al instante (issue #2: blocked visible). */
export function dispatchReport(r: DispatchResult): string {
	const base = `Despachado ${r.agent} en ${r.paneId} (task ${r.taskId}${r.worktreePath ? `, worktree ${r.worktreePath}` : ""}).`;
	const setup = r.setupNote ? ` ${r.setupNote}.` : "";
	if (r.initialBlocked) {
		return `${base}${setup} ATENCIÓN: el prompt inicial fue rechazado con agent_blocked — el agente espera aprobación o input en su pane; decídelo ahí o con dispatch_prompt.`;
	}
	return `${base}${setup} Recibirás el resultado como evento; sigue con tu trabajo.`;
}

/** dispatch_agents: despachos de la sesión, línea por agente. */
export function listDispatches(deps: DispatchDeps): string {
	const recs = deps.registry.list();
	if (recs.length === 0) return "Sin despachos en esta sesión.";
	return recs
		.map((r) => {
			const parts = [r.agent, r.status, r.topology, `pane ${r.paneId}`, `task ${r.taskId}`];
			if (r.worktree) parts.push(`worktree ${r.worktree.branch} (${r.worktree.dir})`);
			if (r.setupCommand) parts.push(`setup ${r.setupCommand}`);
			if (r.keepOpen) parts.push("keepOpen");
			if (r.piArgs && r.piArgs.length > 0) parts.push(`pi: ${r.piArgs.join(" ")}`);
			return parts.join(" · ");
		})
		.join("\n");
}

export async function dispatch(
	deps: DispatchDeps,
	input: DispatchInput,
	env: Record<string, string | undefined>,
): Promise<DispatchResult> {
	// encargo efectivo (task / taskRef) validado ANTES de cualquier side effect
	const task = effectiveTask(input, deps.cwd);
	// spec 008 D2: vacío/whitespace muere aquí — cero llamadas de creación
	if (input.appendSystemPrompt !== undefined && !input.appendSystemPrompt.trim()) {
		throw new Error("pi-dispatch: appendSystemPrompt no puede estar vacío (texto o path a un fichero)");
	}
	if (input.model !== undefined && !input.model.trim()) {
		throw new Error("pi-dispatch: model no puede estar vacío (patrón provider/id que acepta `pi --model`)");
	}

	// spec 002: param > config > builtin, gate kind!=pi, piArgs tempranos (D4/D7)
	const config = deps.getConfig();
	const effective = mergeInput(input, config);
	// tier → model/thinking: el mapa es config (tiers) sobre builtin; los params
	// explícitos ganan campo a campo. Sin tier ni explícitos → spec vacía (hoy)
	const modelSpec = resolveTierSpec(input, mergeTiers(BUILTIN_TIERS, config.tiers));
	// spec 009 D2: gate backend-aware — sustituye a assertHerdrEnv con el mismo
	// contrato de cero side effects previos (auto→local y forzados fallan aquí)
	resolveBackend(env, effective.backend);
	// gate por key PRESENTE (spec 008 D4): config explícita aunque iguale el builtin cuenta
	const resourcesSpecified =
		input.skills !== undefined || input.extensions !== undefined || input.contextFiles !== undefined || input.appendSystemPrompt !== undefined ||
		input.tier !== undefined || input.model !== undefined || input.thinking !== undefined ||
		config.skills !== undefined || config.extensions !== undefined || config.contextFiles !== undefined || config.appendSystemPrompt !== undefined;
	if (effective.kind !== "pi" && resourcesSpecified) {
		throw new Error(
			`pi-dispatch: skills/extensions/contextFiles/appendSystemPrompt/tier/model/thinking solo aplican a kind "pi" (pedido: "${effective.kind}"). Quita esos params o usa kind pi.`,
		);
	}
	// los flags son de la CLI de pi: jamás fluyen a otros kinds (D4).
	// spec 005 D2b: con dagr activo, los hijos heredan pi-dispatch auto-exento.
	const piArgs =
		effective.kind === "pi"
			? buildPiArgs({ ...effective, ...modelSpec }, deps.resourceDirs, deps.dagr?.childrenExempt ? { exemptExtensions: ["pi-dispatch"] } : {})
			: [];

	const cwd = input.cwd ?? deps.cwd;
	let name = await resolveName(deps.run, task, input.name);
	name = avoidRegistry(name, deps.registry, await liveNames(deps.run));
	const topology = effective.topology;

	// spec 005 D3: reserva del task id ANTES de crear topología — el env de linaje
	// (DAGR_RUN/DAGR_TASK) va en el create; born llega tras registry.add.
	const dagrRes = deps.dagr?.reserve(name);
	try {
		return await dispatchArmed(deps, { ...input, task }, effective, piArgs, env, name, topology, cwd, dagrRes?.env);
	} catch (err) {
		// R-E: reserva sin tarea (dispatch fallido) — no contamina el grafo
		deps.dagr?.release(name);
		throw err;
	}
}

/** Fase post-reserva: todo fallo aquí libera la reserva vía el catch de dispatch().
 * `input.task` aquí es ya el encargo EFECTIVO (task/taskRef compuestos y validados). */
async function dispatchArmed(
	deps: DispatchDeps,
	input: DispatchInput & { task: string },
	effective: ReturnType<typeof mergeInput>,
	piArgs: string[],
	env: Record<string, string | undefined>,
	name: string,
	topology: "tab" | "pane" | "workspace",
	cwd: string,
	dagrEnv?: Record<string, string>,
): Promise<DispatchResult> {
	const task = input.task;

	// spec 003: modo de setup validado y detectado ANTES de crear nada (D1/D2:
	// error temprano, CERO side effects). Detección sobre la RAÍZ del repo — el
	// cwd puede ser un subdirectorio (monorepos) y el agente acaba en la raíz
	// del worktree.
	const setupMode = parseSetupMode(input.setupCommand, effective.worktree === true);
	let setupCommand: string | undefined;
	if (setupMode.kind === "auto") {
		const repoRoot = await resolveRepoRoot(deps.run, cwd);
		setupCommand = detectSetupCommand(repoRoot);
		if (setupCommand === undefined) {
			throw new Error(
				`pi-dispatch: sin lockfile conocido en ${repoRoot} (buscados: ${LOCKFILE_COMMANDS.map((c) => c.file).join(", ")}) — pasa setupCommand: "none" si no quieres setup, o el comando explícito`,
			);
		}
	} else if (setupMode.kind === "literal") {
		setupCommand = setupMode.command;
	}

	// worktree ANTES de crear topología (spec D7: error temprano, cero side effects)
	// issue #12: se resuelve por jerarquía param > config > builtin (effective),
	// igual que el resto de keys — no por el input crudo
	let worktree: WorktreeRef | undefined;
	if (effective.worktree === true) {
		worktree = await createWorktree(deps.run, { repo: cwd, name });
	}
	const agentCwd = worktree?.dir ?? cwd;

	// spec 003 D3: setup oculto en el worktree ANTES de crear topología; el
	// fallo (abort + rollback) se cablea en la tarea 5
	let setupNote: string | undefined;
	if (worktree !== undefined && setupCommand !== undefined) {
		try {
			// elapsedMs incluye la espera del mutex (wall-clock percibido, minor 4
			// issue #18): la nota desglosa la cola solo cuando fue material
			const { elapsedMs, queuedMs } = await runSetup(deps.run, { command: setupCommand, cwd: worktree.dir });
			const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
			setupNote =
				queuedMs >= QUEUED_NOTE_THRESHOLD_MS
					? `setup OK (${setupCommand}, ${secs(elapsedMs)} — ${secs(queuedMs)} esperando otro setup)`
					: `setup OK (${setupCommand}, ${secs(elapsedMs)})`;
		} catch (err) {
			// spec 003 D4: aún no hay topología ni agente — solo rollback del
			// worktree, conservador (rollbackNote: wording compartido con agentStart)
			const note = await rollbackNote(deps.run, worktree);
			throw new Error(`${(err as Error).message}${note}`);
		}
	}

	// topología → paneId (dónde vive el agente) + targetId (qué se cierra).
	// issue #11: tab/pane anclan al workspace/pane de ESTA sesión (env de herdr),
	// no al que el usuario tenga enfocado; env ausente → comportamiento histórico.
	let paneId: string;
	let targetId: string;
	if (topology === "pane") {
		paneId = (await paneSplitRight(deps.run, { cwd: agentCwd, pane: env.HERDR_PANE_ID, env: dagrEnv })).paneId;
		targetId = paneId;
	} else if (topology === "workspace") {
		const w = await workspaceCreate(deps.run, { cwd: agentCwd, label: name, env: dagrEnv });
		paneId = w.paneId;
		targetId = w.workspaceId;
	} else {
		const t = await tabCreate(deps.run, { cwd: agentCwd, label: name, workspace: env.HERDR_WORKSPACE_ID, env: dagrEnv });
		paneId = t.paneId;
		targetId = t.tabId;
	}
	let promptResult: "submitted" | "blocked";
	try {
		await agentStart(deps.run, { name, kind: effective.kind, paneId, piArgs });
		promptResult = await agentPrompt(deps.run, { name, text: task });
	} catch (err) {
		// sin agente corriendo no hay nada que vigilar: deshacer topología y worktree.
		// issue #9: si el close de rollback TAMBIÉN falla, el error debe mencionar
		// ambos fallos — si no, la tab queda abierta en silencio.
		let closeNote = "";
		await closeTarget(deps.run, { kind: topology, id: targetId }).catch((closeErr) => {
			closeNote = `\n⚠ rollback: close de ${topology} ${targetId} falló: ${(closeErr as Error).message} — revisa la tab a mano`;
		});
		let note = "";
		if (worktree) {
			note = await rollbackNote(deps.run, worktree);
		}
		throw new Error(`${(err as Error).message}${closeNote}${note}`);
	}

	const rec: DispatchRecord = {
		agent: name,
		taskId: deps.registry.nextTaskId(),
		topology,
		targetId,
		paneId,
		cwd: agentCwd,
		worktree,
		setupCommand,
		keepOpen: effective.keepOpen,
		createdAt: Date.now(),
		status: "live",
		piArgs,
		// spec 007 D9: la task trimada y el kind efectivo viajan en el record para
		// que el board pinta línea completa incluso tras resume (appendEntry spread)
		task,
		kind: effective.kind,
	};
	deps.registry.add(rec);
	// spec 007 R1: línea WORKING 0m al instante — antes del arm para que el
	// widget pinte aunque el watcher tarde en confirmar el arranque
	deps.board?.onDispatched(rec);

	deps.arm(
		{ run: deps.run, spawnWait: deps.spawnWait },
		name,
		(ev) => deps.settleFor()(name, ev),
	);
	// spec 005 D1: nace la tarea del grafo — con el estado REAL de herdr
	deps.dagr?.born({
		agent: name,
		paneId,
		title: firstLine(task),
		blocked: promptResult === "blocked",
	});
	return { agent: name, paneId, taskId: rec.taskId, worktreePath: worktree?.dir, setupNote, initialBlocked: promptResult === "blocked" || undefined };
}
