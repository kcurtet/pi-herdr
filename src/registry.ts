/**
 * Registro de despachos de la sesión: in-memory + persistencia vía
 * appendEntry (customType dispatch-record / dispatch-close — spec 009 D1;
 * el restore acepta TAMBIÉN los legacy herdr-dispatch-* para que el resume
 * de sesiones vivas pre-rename no pierda despachos) y reconstrucción desde
 * la rama activa. reconcile re-arma vigilancia tras resume/crash (spec D6/R10).
 */
import { agentList, closeTarget, type RunFn } from "./herdr.ts";
import type { SettleHandler } from "./settle.ts";
import type { EmitFn, CleanupWorktreeFn } from "./settle.ts";
import type { ChildProcess } from "node:child_process";
import { armWatcher, type WaitPhase, type WatchHandle } from "./watch.ts";
import type { WorktreeRef } from "./worktree.ts";
import { nameSet } from "./slug.ts";
import type { DagrHook } from "./dagr.ts";

export interface DispatchRecord {
	agent: string;
	taskId: string;
	topology: "tab" | "pane" | "workspace";
	/** tab_id / pane_id / workspace_id según topology: el target de close. */
	targetId: string;
	paneId: string;
	cwd: string;
	worktree?: WorktreeRef;
	keepOpen: boolean;
	createdAt: number;
	status: "live" | "closed";
	/** Flags pi que recibió el agente (skills/extensiones, spec 002). */
	piArgs?: string[];
	/** Spec 007 D9: texto completo de la tarea y kind del agente — el board
	 * los pinta tras resume; opcionales porque las entries pre-007 no los traen. */
	task?: string;
	kind?: string;
	/** Comando de setup que corrió en el worktree antes del agente (spec 003). */
	setupCommand?: string;
	/** Spec 006 D5: esc enviado con éxito y settle pendiente — un settle sin
	 * recovery NO cierra el despacho (evento interrupted). VOLÁTIL: se muta tras
	 * el add y jamás se persiste (D8 — resume lo pierde, ventana estrecha). */
	interruptGrace?: boolean;
}

/** Subconjunto de la ExtensionAPI que el registry necesita (seam de tests). */
export interface RegistryHost {
	appendEntry(customType: string, data?: unknown): void;
}

const RECORD_TYPE = "dispatch-record";
const CLOSE_TYPE = "dispatch-close";
/** Entries pre-rename (spec 009 D1 dual-read): SOLO lectura en fromEntries. */
const LEGACY_RECORD_TYPE = "herdr-dispatch-record";
const LEGACY_CLOSE_TYPE = "herdr-dispatch-close";

export class Registry {
	private readonly map = new Map<string, DispatchRecord>();
	/** Máximo taskId EMITIDO (reserva): recuerda ids asignados cuyo record aún no
	 * se ha añadido — cierra la ventana TOCTOU asignar→add (issue #6). */
	private issuedTaskId = 0;

	constructor(private readonly host?: RegistryHost) {}

	/**
	 * Próximo taskId, atómico respecto a add (issue #6): scan de los records
	 * (incluye restaurados, issue #1) y reserva del contador en el MISMO bloque
	 * síncrono. La reserva persiste aunque el add llegue después (incluso tras
	 * awaits futuros en dispatch), así dos dispatch concurrentes jamás reciben
	 * el mismo id. Los ids solo garantizan unicidad: un dispatch que falle tras
	 * asignar deja un hueco, no un duplicado.
	 */
	nextTaskId(): string {
		let max = this.issuedTaskId;
		for (const r of this.map.values()) {
			const m = /^hd-(\d+)$/.exec(r.taskId);
			if (m) max = Math.max(max, Number(m[1]));
		}
		this.issuedTaskId = max + 1;
		return `hd-${max + 1}`;
	}

	add(rec: DispatchRecord): void {
		this.map.set(rec.agent, rec);
		this.host?.appendEntry(RECORD_TYPE, { ...rec });
	}

	get(agent: string): DispatchRecord | undefined {
		return this.map.get(agent);
	}

	/** Como add pero SIN persistir: adopción de records restaurados en resume. */
	adopt(rec: DispatchRecord): void {
		this.map.set(rec.agent, rec);
	}

	list(): DispatchRecord[] {
		return [...this.map.values()];
	}

	markClosed(agent: string): void {
		const rec = this.map.get(agent);
		if (!rec) return;
		rec.status = "closed";
		this.host?.appendEntry(CLOSE_TYPE, { agent });
	}

	/** Replay de entries de la rama activa: records en orden, closures cierran. */
	static fromEntries(entries: unknown[]): Registry {
		const r = new Registry();
		for (const e of entries) {
			const entry = e as { type?: string; customType?: string; data?: { agent?: string } & Partial<DispatchRecord> };
			if (entry?.type !== "custom") continue;
			if ((entry.customType === RECORD_TYPE || entry.customType === LEGACY_RECORD_TYPE) && entry.data?.agent) {
				r.map.set(entry.data.agent, entry.data as DispatchRecord);
			} else if ((entry.customType === CLOSE_TYPE || entry.customType === LEGACY_CLOSE_TYPE) && entry.data?.agent) {
				const rec = r.map.get(entry.data.agent);
				if (rec) rec.status = "closed";
			}
		}
		return r;
	}
}

export interface ReconcileDeps {
	run: RunFn;
	registry: Registry;
	cwd: string;
	spawnWait: (name: string, phase?: WaitPhase) => ChildProcess;
	arm: typeof armWatcher;
	settleFor: () => SettleHandler;
	emit: EmitFn;
	cleanupWorktree: CleanupWorktreeFn;
	/** Grabado dagr (spec 005): muertos en reconcile → gone. */
	dagr?: DagrHook;
}

/**
 * Tras resume/crash: vivos (según herdr agent list) recuperan watcher;
 * muertos se marcan closed y su worktree pendiente se limpia UNA vez.
 * Devuelve los agentes re-armados.
 */
export async function reconcile(deps: ReconcileDeps): Promise<string[]> {
	const agents = await agentList(deps.run);
	const liveNames = nameSet(agents);
	const reArmed: string[] = [];
	for (const rec of deps.registry.list()) {
		if (rec.status !== "live") continue;
		if (liveNames.has(rec.agent)) {
			deps.arm(
				{ run: deps.run, spawnWait: deps.spawnWait },
				rec.agent,
				(ev) => deps.settleFor()(rec.agent, ev),
			);
			reArmed.push(rec.agent);
			continue;
		}
		// muerto: cleanup de worktree pendiente UNA vez, luego closed (sin close:
		// el agente y su pane ya no existen)
		deps.dagr?.gone(rec.agent, "reconciled: agent absent");
		await abandonDispatch(deps, rec, false);
	}
	return reArmed;
}

/** Cierre best-effort del target topológico: devuelve el error si falla (lo decide el caller). */
export async function closeRecord(run: RunFn, rec: DispatchRecord): Promise<Error | undefined> {
	try {
		await closeTarget(run, { kind: rec.topology, id: rec.targetId });
	} catch (err) {
		return err as Error;
	}
	return undefined;
}

/**
 * Abandona un despacho vivo: cleanup del worktree pendiente (best-effort) +
 * close del target topológico (salvo close=false: el target ya no existe,
 * p.ej. agente muerto en reconcile) + markClosed. Idempotente por estado.
 * Devuelve el error del close si falló: el caller decide cómo reportarlo
 * (stopAgent lo menciona; shutdownCleanup/reconcile lo tragan a propósito).
 */
async function abandonDispatch(deps: CleanupDeps, rec: DispatchRecord, close = true): Promise<Error | undefined> {
	if (rec.worktree) {
		await deps.cleanupWorktree(deps.run, rec.worktree).catch(() => undefined);
		rec.worktree = undefined;
	}
	const closeErr = close ? await closeRecord(deps.run, rec) : undefined;
	deps.registry.markClosed(rec.agent);
	return closeErr;
}

export interface CleanupDeps {
	run: RunFn;
	registry: Registry;
	cleanupWorktree: CleanupWorktreeFn;
	/** Grabado dagr (spec 005 D0): stop/shutdown → canceled. */
	dagr?: DagrHook;
}

/** dispatch_stop: abandona ya — cleanup worktree + close + markClosed. */
export async function stopAgent(deps: CleanupDeps, agent: string): Promise<string> {
	const rec = deps.registry.get(agent);
	if (!rec) throw new Error(`pi-dispatch: despacho "${agent}" no encontrado. Usa dispatch_agents para listar.`);
	if (rec.status === "closed") throw new Error(`pi-dispatch: "${agent}" ya está cerrado.`);
	const closeErr = await abandonDispatch(deps, rec);
	deps.dagr?.canceled(agent, "dispatch_stop");
	if (closeErr) {
		// issue #9: jamás afirmar 'cerrado' si el close falló — la tab puede seguir abierta
		return `Despacho ${agent} detenido; ojo: close de ${rec.topology} ${rec.targetId} falló — ${closeErr.message}. Revisa la tab a mano.`;
	}
	return `Despacho ${agent} detenido y ${rec.topology} cerrado.`;
}

/** dispatch_stop completo (spec D1): para el watcher ANTES de cerrar el despacho.
 * Issue #17: el handle parado sale del map — sin esto queda huérfano aunque
 * ya no vigila nada (la membresía solo la consultan stopDispatch/prompt). */
export async function stopDispatch(
	deps: CleanupDeps & { watchers: Map<string, WatchHandle> },
	agent: string,
): Promise<string> {
	deps.watchers.get(agent)?.stop();
	deps.watchers.delete(agent);
	return stopAgent(deps, agent);
}

/** session_shutdown: cierra todo lo live, idempotente, sin lanzar por fallos individuales. */
export async function shutdownCleanup(deps: CleanupDeps): Promise<void> {
	for (const rec of deps.registry.list()) {
		if (rec.status !== "live") continue;
		await abandonDispatch(deps, rec);
		deps.dagr?.canceled(rec.agent, "fin de sesión");
	}
}
