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
import { printfArg, settleJob, type SettleJob } from "../jobs/settle.ts";
import type { WatchJob } from "../jobs/watch.ts";
import { launchWithoutPrompt, rollbackLaunch, type LaunchArgs, type LaunchEnv } from "./launch.ts";
import { effectiveTask } from "./task.ts";

/** `name` stays in the type only to be dropped (a top-level name is not a param: with N > 1 it could only collide); it is per item. */
export interface DelegateArgs extends Omit<LaunchArgs, "task" | "taskRef"> {
	tasks: LaunchArgs[];
}

/** What the tool handler sees of pi: whether pi-monitor is loaded, and its `executeTool` for the nested call. */
export interface MonitorSeam {
	/** `ctx.tools` has `monitor`: pi-monitor is loaded in this pi. */
	hasMonitor: boolean;
	/** `ctx.executeTool("monitor", args)`: the outcome as pi reports it. */
	/** The job args of the tools that go through the seam: a settle job (#60) or a watch job (#62). */
	startJob(args: SettleJob["monitorArgs"] | WatchJob["monitorArgs"]): Promise<{ taskId?: string; isError: boolean; text: string; logs?: unknown }>;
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
 * exec with E2BIG — after the agent was launched. Measured on the ENCODED text (a backslash or a newline
 * doubles), `taskRef` content included. Rejected before anything is created.
 */
export const MAX_TASK_BYTES = 100 * 1024;

/** What the task measures once encoded for the job's command. */
function encodedBytes(text: string): number {
	return Buffer.byteLength(printfArg(text), "utf8");
}

function tooBig(bytes: number): string {
	return `demasiado grande: ${Math.ceil(bytes / 1024)} KiB (codificado para el comando del job), el máximo es ${MAX_TASK_BYTES / 1024} KiB — uno mayor muere con E2BIG tras lanzar el agente; parte el encargo en varios más pequeños`;
}

/** The item's task as the launch will read it (`taskRef` included), or `undefined` when the launch will refuse it (it reports why). */
function pendingText(item: LaunchArgs, env: LaunchEnv): string | undefined {
	try {
		return effectiveTask(item, { cwd: env.cwd, home: env.env.HOME }, "herdr_delegate");
	} catch {
		return undefined;
	}
}

/** The top-level params an item inherits: the launch keys and nothing else — an unknown top-level prop (`task`, `name`, `keep`, …) is never a default. */
const LAUNCH_DEFAULT_KEYS = ["cwd", "kind", "topology", "skills", "extensions", "contextFiles", "appendSystemPrompt", "tier", "model", "thinking"] as const;

function launchDefaults(args: DelegateArgs): Partial<LaunchArgs> {
	const defaults: Partial<LaunchArgs> = {};
	for (const key of LAUNCH_DEFAULT_KEYS) {
		if (args[key] !== undefined) Object.assign(defaults, { [key]: args[key] });
	}
	return defaults;
}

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
	// Only the launch keys of the top level are every item's defaults; a top-level name is dropped (per item only).
	const defaults = launchDefaults(args);
	const entries: DelegateEntry[] = [];
	for (const [index, raw] of tasks.entries()) {
		const item: LaunchArgs = { ...defaults, ...(raw ?? {}) };
		if (!hasTask(item)) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, "hace falta `task` o `taskRef`")) });
			continue;
		}
		// Before anything is created, on the text as the launch will read it; delegateOne checks the exact text again (trailer included).
		const text = pendingText(item, env);
		if (text !== undefined && encodedBytes(text) > MAX_TASK_BYTES) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, tooBig(encodedBytes(text)))) });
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
		// Never in a worktree before #64: the settle job closes the tab but nothing removes a checkout, so #59's default (a
		// worktree whenever `cwd` is in a repo) is opted out here; the `worktree`/`setupCommand` params arrive with #64.
		prepared = await launchWithoutPrompt({ client, args: { ...item, worktree: false }, env, tool: "herdr_delegate" });
		// The authority on the size: the exact text that travels (trailer included); the launch is undone with the rest.
		const bytes = encodedBytes(prepared.text);
		if (bytes > MAX_TASK_BYTES) throw HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, tooBig(bytes));
		// The cwd and the topology as they came out (a worktree launch, #59, changes both), not as planned.
		const job = settleJob({ name: prepared.name, paneId: prepared.created.paneId, tabId: prepared.created.tabId, cwd: prepared.cwd, task: prepared.text, topology: prepared.record.topology, herdrBin: opts.herdrBin, pollMs: opts.pollMs });
		const started = await seam.startJob(job.monitorArgs);
		if (started.isError || !started.taskId) {
			const reason = started.text.trim() || (started.isError ? "pi-monitor devolvió isError sin texto" : "pi-monitor no devolvió taskId");
			throw HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, `el job de asentamiento no arrancó: ${reason}`);
		}
		return { index, name: prepared.name, ...prepared.created, cwd: prepared.cwd, taskId: started.taskId };
	} catch (cause) {
		if (prepared) {
			// The launch stood (the agent came up, so the undo is conservative, as after a failed start) and the job did not: undo it (always throws).
			try {
				await rollbackLaunch({ client, env, record: prepared.record, failure: { kind: "start", cause }, tool: "herdr_delegate" });
			} catch (rolled) {
				return { index, error: withoutPrefix(rolled) };
			}
		}
		return { index, error: withoutPrefix(cause) };
	}
}
