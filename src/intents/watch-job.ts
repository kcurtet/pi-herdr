/**
 * `herdr_watch` v2 (#62; spec D5/D6/D16): a non-blocking subscription on an agent or on a pane, as one
 * job under pi-monitor's `monitor`. The tool returns the job's identity at once; the notice (the job's
 * protocol line, then the target's last clean lines — `src/jobs/watch.ts`) arrives as a message that
 * triggers the turn. Nothing here waits, kills, closes or prompts: the job is an observer, and only
 * `monitor_stop` or the job's TTL end it.
 *
 * The orchestrator's rulings on the ticket's edges (README, herdr_watch): (1) `keep` together with
 * `match`/`regex` on a pane is refused — `wait-output` has no cursor, a second wait would re-match the
 * same line; (2) a target that does not exist at call time is refused at once and nothing is started
 * (`GONE` is only for a target that vanishes after the job started); (3) an agent that goes `working →
 * blocked` is `SETTLED blocked <name> <pane> -` — a settle, and nothing is closed (blocked has no
 * `completion_seq`). That `match`/`regex` are for a pane only is the spec's (D6), not a ruling.
 */

import { type HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError, withoutPrefix } from "../errors.ts";
import { MONITOR_INSTALL } from "../jobs/protocol.ts";
import { agentWatchJob, paneWatchJob, type PaneWatchInput, type WatchJob } from "../jobs/watch.ts";
import type { SessionSnapshot } from "../herdr-types.ts";
import { barePaneIds, describeAgents } from "./format.ts";
import type { MonitorSeam } from "./delegate.ts";

export interface WatchJobArgs {
	agent?: string;
	pane?: string;
	keep?: boolean;
	match?: string;
	regex?: string;
	lines?: number;
}

export interface WatchJobOpts {
	/** `HERDR_BIN_PATH` when set: the binary the job's shell runs. */
	herdrBin?: string;
	/** The job's poll (spec: 2 s; tests shorten it). */
	pollMs?: number;
	/** The extension's environment, for the own-pane refusal (`HERDR_PANE_ID`). */
	env?: Record<string, string | undefined>;
}

export interface WatchJobResult {
	text: string;
	taskId?: string;
	description: string;
	logs?: unknown;
	target: "agent" | "pane";
	paneId: string;
	name?: string;
	keep: boolean;
}

export interface WatchJobCommand {
	client: Pick<HerdrClient, "snapshot">;
	args: WatchJobArgs;
	seam: MonitorSeam;
	opts?: WatchJobOpts;
}

/** R5: the line when pi-monitor is not loaded — the install line and the pure-CLI recipe; nothing is started. */
function missingMonitor(target: string): string {
	const recipe = target === "agent" ? "`herdr agent wait <nombre> --until idle --until done --until blocked` (bash), luego herdr_read" : "`herdr pane process-info --pane <id>` sondeado (bash) hasta que el foreground sea el shell; o `herdr pane wait-output <id> --match <texto>`";
	return `pi-monitor no está cargado en este pi (no hay tool \`monitor\`): no se arrancó nada. Instálalo con \`${MONITOR_INSTALL}\` y reinicia pi (o /reload), y vuelve a llamar a herdr_watch. Receta sin pi-monitor (README, herdr_watch): ${recipe}.`;
}

/** `w1:p1 (alpha), w1:p2, w2:p2 (sin nombre)`: every pane, with its agent's name when it has one. */
function describePanes(snapshot: SessionSnapshot): string {
	const byPane = new Map(snapshot.agents.map((a) => [a.pane_id, a]));
	return snapshot.panes.map((p) => (byPane.has(p.pane_id) ? `${p.pane_id} (${byPane.get(p.pane_id)?.name ?? "sin nombre"})` : p.pane_id)).join(", ");
}

function validate(args: WatchJobArgs): { kind: "agent" | "pane"; target: string; keep: boolean; lines: number; match?: PaneWatchInput["match"] } {
	const given = [args.agent, args.pane].filter((t) => (t ?? "").trim() !== "");
	if (given.length !== 1) throw HerdrToolsError.validation("herdr_watch target", "exactamente uno de agent o pane (un objetivo por llamada)");
	const kind = (args.agent ?? "").trim() !== "" ? "agent" : "pane";
	const target = (given[0] ?? "").trim();
	if (args.keep !== undefined && typeof args.keep !== "boolean") throw HerdrToolsError.validation("herdr_watch keep", "debe ser true o false");
	const keep = args.keep === true;
	const hasMatch = (args.match ?? "").trim() !== "";
	const hasRegex = (args.regex ?? "").trim() !== "";
	if (hasMatch && hasRegex) throw HerdrToolsError.validation("herdr_watch match/regex", "exactamente uno de match o regex");
	if ((hasMatch || hasRegex) && kind === "agent") throw HerdrToolsError.validation("herdr_watch match/regex", "solo con un panel (pane): la salida de un agente se lee con herdr_read, y su settle ya lleva sus últimas líneas");
	// Ruling (1): wait-output has no cursor — a second wait would re-match the same line.
	if ((hasMatch || hasRegex) && keep) throw HerdrToolsError.validation("herdr_watch keep", '`keep` es para el predicado "command ended"; para `match`/`regex`, llama sin `keep` y vuelve a llamar cuando quieras otra línea');
	const lines = args.lines ?? 10;
	if (!Number.isInteger(lines) || lines < 1 || lines > 12) throw HerdrToolsError.validation("herdr_watch lines", `debe ser un entero entre 1 y 12 (recibido ${args.lines})`);
	// Validated here, before anything is started (as herdr_run): herdr would answer `invalid_regex` with the job already running — a job burned for a `FAILED … exit 4`.
	if (hasRegex) {
		try {
			void new RegExp(args.regex ?? "");
		} catch (err) {
			throw HerdrToolsError.validation("herdr_watch regex", `regex inválida: ${withoutPrefix(err)}`);
		}
	}
	const match: PaneWatchInput["match"] = hasMatch ? { type: "substring", value: args.match ?? "" } : hasRegex ? { type: "regex", value: args.regex ?? "" } : undefined;
	return { kind, target, keep, lines, ...(match ? { match } : {}) };
}

/** Ruling (2): the target must exist now. An agent is found by name or pane_id; a pane by its id (an agent pane is allowed: the predicate is the shell's — but never the own pane: its foreground is this pi until the session ends). */
function resolve(snapshot: SessionSnapshot, plan: ReturnType<typeof validate>, env: Record<string, string | undefined>): { paneId: string; name?: string } {
	if (plan.kind === "agent") {
		const agent = snapshot.agents.find((a) => a.name === plan.target) ?? snapshot.agents.find((a) => a.pane_id === plan.target);
		if (!agent) throw HerdrToolsError.validation(`herdr_watch agent "${plan.target}"`, `no existe; agentes: ${describeAgents(snapshot.agents)}; paneles sin agente: ${barePaneIds(snapshot).join(", ") || "(ninguno)"}`);
		if (agent.pane_id === env.HERDR_PANE_ID) throw HerdrToolsError.validation(`herdr_watch agent "${plan.target}"`, `es tu propio panel (${agent.pane_id}): sus settles ya son tus turnos; vigila a otros agentes`);
		return { paneId: agent.pane_id, ...(agent.name ? { name: agent.name } : {}) };
	}
	if (!snapshot.panes.some((p) => p.pane_id === plan.target)) throw HerdrToolsError.validation(`herdr_watch pane "${plan.target}"`, `no existe; paneles: ${describePanes(snapshot)}`);
	if (plan.target === env.HERDR_PANE_ID) throw HerdrToolsError.validation(`herdr_watch pane "${plan.target}"`, `es tu propio panel (${plan.target}): su foreground es este pi, que no acaba hasta la sesión; vigila a otros paneles`);
	return { paneId: plan.target };
}

export async function watchJob({ client, args, seam, opts = {} }: WatchJobCommand): Promise<WatchJobResult> {
	const plan = validate(args);
	// Spec §4: without herdr every tool fails with the clear `sin herdr` error — so the target is resolved before pi-monitor is consulted.
	const { paneId, name } = resolve(await client.snapshot(), plan, opts.env ?? {});
	if (!seam.hasMonitor) return { text: missingMonitor(plan.kind), description: "", target: plan.kind, paneId, ...(name ? { name } : {}), keep: plan.keep };
	const job: WatchJob = plan.kind === "agent" ? agentWatchJob({ name: name ?? paneId, paneId, herdrBin: opts.herdrBin, pollMs: opts.pollMs, lines: plan.lines, keep: plan.keep }) : paneWatchJob({ paneId, herdrBin: opts.herdrBin, pollMs: opts.pollMs, lines: plan.lines, keep: plan.keep, match: plan.match });
	const started = await seam.startJob(job.monitorArgs);
	if (started.isError || !started.taskId) throw HerdrToolsError.validation("herdr_watch", `pi-monitor no arrancó el job: ${started.text.trim() || (started.isError ? "isError sin texto" : "sin taskId")}`);
	const what =
		plan.kind === "agent"
			? `${plan.match ? "" : "a "}${name ?? paneId} (${paneId})`
			: `el panel ${paneId}`;
	const event = plan.match
		? `Aviso cuando salga la línea (${plan.match.type === "regex" ? "regex" : "match"} ${JSON.stringify(plan.match.value)}): MATCH ${paneId} <línea> + sus últimas ${plan.lines} líneas limpias.`
		: plan.kind === "agent"
			? plan.keep
				? "keep: espera el siguiente turno sea cual sea su estado y te avisa en CADA settle: SETTLED <estado> <nombre> <panel> <seq> + sus últimas líneas limpias."
				: "Si ya está idle|done|blocked → aviso en el acto IDLE <nombre> <estado> (nunca se fabrica un settle); si está working → SETTLED <estado> <nombre> <panel> <seq> + sus últimas líneas limpias cuando asiente."
			: plan.keep
				? "keep: aviso en CADA fin de comando (DONE " + paneId + " + últimas líneas limpias), sin IDLE aunque ya esté en el prompt."
				: "Si ya está en el prompt → aviso en el acto IDLE " + paneId + "; si corre un comando → DONE " + paneId + " + sus últimas líneas limpias cuando el shell vuelva al foreground.";
	return {
		taskId: started.taskId,
		description: job.description,
		logs: started.logs,
		target: plan.kind,
		paneId,
		...(name ? { name } : {}),
		keep: plan.keep,
		text: `Vigilando ${what} — job ${started.taskId}. ${event} Si el objetivo desaparece: GONE. Nunca mata, cierra ni interrumpe nada; sin timeout (TTL 7 días): para con monitor_stop ${started.taskId}.`,
	};
}
