/**
 * `herdr_delegate` (#60, #61; spec D3/D4/D16): one-shot delegation, in a batch. Per item: the launch steps of
 * `herdr_launch` (#56) WITHOUT the prompt, then a settle job started through pi-monitor's `monitor`
 * tool (the nested call, D4). The job is the single submission (D3): it prompts the child, waits for
 * its settle, prints the protocol and closes what was launched — the tool returns at once with the entry.
 * The job's own params (#61): `keep` (every settle reported, what was launched kept for the next turn) and
 * `timeoutMinutes` (the job's clock). Both are a top-level default and a per-item override, like the launch
 * params, and never reach the launch. Per-item `worktree`/`setupCommand` (#64) are the launch's, and a
 * worktree launch's job applies the cleanup rule (D7) at the end: clean and merged → removed; else kept, said why.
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
import type { MailboxJob } from "../jobs/mailbox.ts";
import { launchWithoutPrompt, rollbackLaunch, type LaunchArgs, type LaunchEnv } from "./launch.ts";
import { effectiveTask } from "./task.ts";

/** #61: the job params — the settle job's, never the launch's (`LaunchArgs` stays without them). */
export interface JobParams {
	/** Report every settle and keep what was launched for the next turn: `herdr_send` continues it, `herdr_close` ends it. */
	keep?: boolean;
	/** The job's own clock, in minutes (any positive number: the seconds are rounded up). When it runs out the child is killed and what was launched closed (TIMEOUT, exit 4). Never pi-monitor's `timeout_ms`. */
	timeoutMinutes?: number;
}

/** `name` stays in the type only to be dropped (a top-level name is not a param: with N > 1 it could only collide); it is per item. */
export interface DelegateArgs extends JobParams, Omit<LaunchArgs, "task" | "taskRef"> {
	tasks: Array<LaunchArgs & JobParams>;
}

/** What the tool handler sees of pi: whether pi-monitor is loaded, and its `executeTool` for the nested call. */
export interface MonitorSeam {
	/** `ctx.tools` has `monitor`: pi-monitor is loaded in this pi. */
	hasMonitor: boolean;
	/** `ctx.executeTool("monitor", args)` with the job args of the tools that go through the seam (a settle job #60, a watch job #62, a mailbox job #63): the outcome as pi reports it. */
	startJob(args: SettleJob["monitorArgs"] | WatchJob["monitorArgs"] | MailboxJob["monitorArgs"]): Promise<{ taskId?: string; isError: boolean; text: string; logs?: unknown }>;
}

export interface DelegateEntry {
	index: number;
	name?: string;
	paneId?: string;
	tabId?: string;
	workspaceId?: string;
	cwd?: string;
	taskId?: string;
	/** #61: the job keeps what was launched (only when true). */
	keep?: boolean;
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
	item: LaunchArgs & JobParams;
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

/** The top-level params an item inherits: the launch keys and the job's two, and nothing else — an unknown top-level prop (`task`, `name`, …) is never a default. */
const LAUNCH_DEFAULT_KEYS = ["cwd", "kind", "topology", "skills", "extensions", "contextFiles", "appendSystemPrompt", "tier", "model", "thinking", "worktree", "setupCommand"] as const;
const JOB_DEFAULT_KEYS: readonly (keyof JobParams)[] = ["keep", "timeoutMinutes"];

function itemDefaults(args: DelegateArgs): Partial<LaunchArgs & JobParams> {
	const defaults: Partial<LaunchArgs & JobParams> = {};
	for (const key of [...LAUNCH_DEFAULT_KEYS, ...JOB_DEFAULT_KEYS]) {
		if (args[key] !== undefined) Object.assign(defaults, { [key]: args[key] });
	}
	return defaults;
}

/** `timeoutMinutes`: absent, or a positive finite number (the schema says the same; the handler is the authority for a model that bypasses it). */
function validTimeoutMinutes(value: unknown): boolean {
	return value === undefined || (typeof value === "number" && Number.isFinite(value) && value > 0);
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
	// The launch keys and the job's two of the top level are every item's defaults; a top-level name is dropped (per item only).
	const defaults = itemDefaults(args);
	const entries: DelegateEntry[] = [];
	for (const [index, raw] of tasks.entries()) {
		const item: LaunchArgs & JobParams = { ...defaults, ...(raw ?? {}) };
		if (!hasTask(item)) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, "hace falta `task` o `taskRef`")) });
			continue;
		}
		if (!validTimeoutMinutes(item.timeoutMinutes)) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, `\`timeoutMinutes\` debe ser un número de minutos mayor que 0 (recibido: ${Number.isNaN(item.timeoutMinutes) ? "NaN" : JSON.stringify(item.timeoutMinutes)})`)) });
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
	const text = `${ok} de ${entries.length} encargos en marcha (el aviso de cada uno llega al asentar: SETTLED, sus últimas líneas, CLOSED — o KEPT y el siguiente aviso en cada ronda, ciérralo con herdr_close).`;
	return { entries, text: [text, ...entries.map(line)].join("\n") };
}

function line(e: DelegateEntry): string {
	if (e.error) return `${e.index}: ERROR — ${e.error}`;
	return `${e.index}: ${e.name} (${e.paneId} · tab ${e.tabId}) job ${e.taskId}${e.keep ? " (keep: cada ronda avisa; la siguiente con herdr_send, ciérralo con herdr_close)" : ""}`;
}

/** One item on its own: launch (no prompt) → start the settle job; a job that does not start undoes the launch (R-60b). */
async function delegateOne({ client, item, index, env, seam, opts }: ItemCommand): Promise<DelegateEntry> {
	let prepared: Awaited<ReturnType<typeof launchWithoutPrompt>> | undefined;
	const { keep, timeoutMinutes, ...launchArgs } = item;
	try {
		// #64: per-item `worktree`/`setupCommand` go through the launch's worktree path (#59's default inside a repo too); the
		// settle job applies the cleanup rule at the end (D7): only a clean, merged checkout goes.
		prepared = await launchWithoutPrompt({ client, args: launchArgs, env, tool: "herdr_delegate" });
		// The authority on the size: the exact text that travels (trailer included); the launch is undone with the rest.
		const bytes = encodedBytes(prepared.text);
		if (bytes > MAX_TASK_BYTES) throw HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, tooBig(bytes));
		// The cwd and the topology as they came out (a worktree launch, #59, changes both), not as planned.
		// The job's clock is the job's own (never pi-monitor's `timeout_ms`): the settle job takes it in ms, rounded up to the second.
		// `keep` is normalised like `timeoutMinutes` is validated: only the boolean `true` keeps (a model bypassing the schema with `keep: "yes"` gets a one-shot job and no `keep` in the entry).
		// #64: a worktree launch hands the job its workspace (the removal's target), the base the checkout was born from, and the repo and the
		// branch (the worktree's name) for the `branch -d` after the removal (the launch's undo's rule); the job decides by the cwd's
		// path alone whether it is ours (the convention), so the job carries no step for another cwd.
		const job = settleJob({ name: prepared.name, paneId: prepared.created.paneId, tabId: prepared.created.tabId, cwd: prepared.cwd, task: prepared.text, topology: prepared.record.topology, herdrBin: opts.herdrBin, pollMs: opts.pollMs, keep: keep === true, timeoutMs: timeoutMinutes === undefined ? undefined : timeoutMinutes * 60_000, ...(prepared.wt ? { worktree: { workspaceId: prepared.created.workspaceId, base: prepared.wt.base, repo: prepared.wt.repo.root, branch: prepared.name } } : {}) });
		const started = await seam.startJob(job.monitorArgs);
		if (started.isError || !started.taskId) {
			const reason = started.text.trim() || (started.isError ? "pi-monitor devolvió isError sin texto" : "pi-monitor no devolvió taskId");
			throw HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, `el job de asentamiento no arrancó: ${reason}`);
		}
		return { index, name: prepared.name, ...prepared.created, cwd: prepared.cwd, taskId: started.taskId, ...(keep === true ? { keep: true } : {}) };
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
