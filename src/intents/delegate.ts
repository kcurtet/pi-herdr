/**
 * `herdr_delegate` (#60; spec D3/D4/D16): one-shot delegation. Per item: the launch steps of
 * `herdr_launch` (#56) WITHOUT the prompt, then a settle job started through pi-monitor's `monitor`
 * tool (the nested call, D4). The job is the single submission (D3): it prompts the child, waits for
 * its settle, prints the protocol and closes what was launched — the tool returns at once with the entry.
 *
 * Items run strictly in order, one at a time (R-60c), each on its own: a failed item is undone
 * alone (#56's rollback) and does not stop the others. Without pi-monitor nothing is launched
 * (R-60a): every entry says how to install it and the pure-CLI recipe.
 */

import { type HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError, withoutPrefix } from "../errors.ts";
import { MONITOR_INSTALL } from "../jobs/protocol.ts";
import { settleJob, type SettleJob } from "../jobs/settle.ts";
import { launchWithoutPrompt, rollbackLaunch, type LaunchArgs, type LaunchEnv } from "./launch.ts";

/** `name` stays in the type only to be dropped (a top-level name is not a param: with N > 1 it could only collide); it is per item. */
export interface DelegateArgs extends Omit<LaunchArgs, "task" | "taskRef"> {
	tasks: LaunchArgs[];
}

/** What the tool handler sees of pi: whether pi-monitor is loaded, and its `executeTool` for the nested call. */
export interface MonitorSeam {
	/** `ctx.tools` has `monitor`: pi-monitor is loaded in this pi. */
	hasMonitor: boolean;
	/** `ctx.executeTool("monitor", args)`: the outcome as pi reports it. */
	startJob(args: SettleJob["monitorArgs"]): Promise<{ taskId?: string; isError: boolean; text: string }>;
}

export interface DelegateEntry {
	index: number;
	name?: string;
	paneId?: string;
	tabId?: string;
	workspaceId?: string;
	cwd?: string;
	taskId?: string;
	error?: string;
}

export interface DelegateResult {
	entries: DelegateEntry[];
	text: string;
}

export interface DelegateCommand {
	client: HerdrClient;
	args: DelegateArgs;
	env: LaunchEnv;
	seam: MonitorSeam;
	opts?: { herdrBin?: string; pollMs?: number };
}

interface ItemCommand extends Omit<DelegateCommand, "args"> {
	item: LaunchArgs;
	index: number;
	opts: { herdrBin?: string; pollMs?: number };
}

/**
 * A task larger than this cannot travel inside the job's command: Linux's MAX_ARG_STRLEN (128 KiB) kills the
 * exec with E2BIG — after the agent was launched. Rejected before anything is created.
 */
export const MAX_TASK_BYTES = 100 * 1024;

function hasTask(item: LaunchArgs): boolean {
	return (item.task?.trim() ?? "") !== "" || (item.taskRef?.trim() ?? "") !== "";
}

/** R-60a: the entry when pi-monitor is not loaded — the install line and the pure-CLI recipe; nothing is launched. */
function missingMonitor(): string {
	return (
		`pi-monitor no está cargado en este pi (no hay tool \`monitor\`): no se lanzó nada para este item. ` +
		`Instálalo con \`${MONITOR_INSTALL}\` y reinicia pi (o /reload), y vuelve a llamar a herdr_delegate. ` +
		`Receta sin pi-monitor (README, herdr_delegate): herdr_launch con el task, luego \`herdr agent wait <name>\` hasta que asiente, herdr_read y herdr_close.`
	);
}

export async function delegate({ client, args, env, seam, opts = {} }: DelegateCommand): Promise<DelegateResult> {
	const tasks = Array.isArray(args.tasks) ? args.tasks : [];
	if (tasks.length === 0) throw HerdrToolsError.validation("herdr_delegate tasks", "al menos un item");
	// Every top-level launch param is the default of each item; a top-level name is dropped (per item only).
	const { tasks: _items, name: _topLevelName, ...topLevel } = args;
	const entries: DelegateEntry[] = [];
	for (const [index, raw] of tasks.entries()) {
		const item: LaunchArgs = { ...topLevel, ...(raw ?? {}) };
		if (!hasTask(item)) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, "hace falta `task` o `taskRef`")) });
			continue;
		}
		const bytes = Buffer.byteLength(item.task ?? "", "utf8");
		if (bytes > MAX_TASK_BYTES) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}].task`, `demasiado grande: ${Math.ceil(bytes / 1024)} KiB, el máximo es 100 KiB — el texto viaja dentro del comando del job y uno mayor muere con E2BIG tras lanzar el agente; parte el encargo en varios más pequeños`)) });
			continue;
		}
		if (!seam.hasMonitor) {
			entries.push({ index, error: missingMonitor() });
			continue;
		}
		entries.push(await delegateOne({ client, item, index, env, seam, opts }));
	}
	const ok = entries.filter((e) => e.taskId).length;
	const text = `${ok} de ${entries.length} encargos en marcha (el aviso de cada uno llega al asentar: SETTLED, sus últimas líneas, CLOSED).`;
	return { entries, text: [text, ...entries.map(line)].join("\n") };
}

function line(e: DelegateEntry): string {
	return e.error ? `${e.index}: ERROR — ${e.error}` : `${e.index}: ${e.name} (${e.paneId} · tab ${e.tabId}) job ${e.taskId}`;
}

/** One item on its own: launch (no prompt) → start the settle job; a job that does not start undoes the launch (R-60b). */
async function delegateOne({ client, item, index, env, seam, opts }: ItemCommand): Promise<DelegateEntry> {
	let prepared: Awaited<ReturnType<typeof launchWithoutPrompt>> | undefined;
	try {
		prepared = await launchWithoutPrompt({ client, args: item, env, tool: "herdr_delegate" });
		const job = settleJob({ name: prepared.name, paneId: prepared.created.paneId, tabId: prepared.created.tabId, cwd: prepared.plan.cwd, task: prepared.text, topology: prepared.plan.topology, herdrBin: opts.herdrBin, pollMs: opts.pollMs });
		const started = await seam.startJob(job.monitorArgs);
		if (started.isError || !started.taskId) {
			const reason = started.text.trim() || (started.taskId ? "pi-monitor devolvió isError sin texto" : "pi-monitor no devolvió taskId");
			throw HerdrToolsError.validation("herdr_delegate job", `el job de asentamiento no arrancó — ${reason}`);
		}
		return { index, name: prepared.name, ...prepared.created, cwd: prepared.plan.cwd, taskId: started.taskId };
	} catch (cause) {
		if (prepared) {
			// The launch stood and the job did not: undo it like a failed launch (always throws).
			try {
				await rollbackLaunch({ client, env, record: prepared.record, cause, tool: "herdr_delegate" });
			} catch (rolled) {
				return { index, error: withoutPrefix(rolled) };
			}
		}
		return { index, error: withoutPrefix(cause) };
	}
}
