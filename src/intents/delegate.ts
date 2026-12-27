/**
 * `herdr_delegate` (#60; spec D3/D4/D16): one-shot delegation. Per item: the launch steps of
 * `herdr_launch` (#56) WITHOUT the prompt, then a settle job started through pi-monitor's `monitor`
 * tool (the nested call, D4). The job is the single submission (D3): it prompts the child, waits for
 * its settle, prints the protocol and closes the tab — the tool returns at once with the entry.
 *
 * Items run strictly in order, one at a time (R-60c), each on its own: a failed item is undone
 * alone (#56's rollback) and does not stop the others. Without pi-monitor nothing is launched
 * (R-60a): every entry says how to install it.
 */

import { type HerdrClient } from "../client/herdr.ts";
import { HerdrToolsError, withoutPrefix } from "../errors.ts";
import { MONITOR_INSTALL } from "../jobs/protocol.ts";
import { settleJob, type SettleJob } from "../jobs/settle.ts";
import { launchWithoutPrompt, rollbackLaunch, type LaunchArgs, type LaunchEnv } from "./launch.ts";

/** One item: its task (required, checked here so the others still run) and any launch param it overrides. */
export type DelegateItem = LaunchArgs;
export interface DelegateArgs extends Omit<LaunchArgs, "task" | "taskRef"> {
	tasks: DelegateItem[];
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

/** `keep` and `timeoutMinutes` are the next ticket's (#61): the batch has no per-item keep yet. */
const DEFAULT_KEYS = ["cwd", "kind", "topology", "skills", "extensions", "contextFiles", "appendSystemPrompt", "tier", "model", "thinking"] as const;

function defaultsOf(args: DelegateArgs): LaunchArgs {
	const out: Record<string, unknown> = {};
	for (const key of DEFAULT_KEYS) if (args[key] !== undefined) out[key] = args[key];
	return out as LaunchArgs;
}

function hasTask(item: LaunchArgs): boolean {
	return (item.task?.trim() ?? "") !== "" || (item.taskRef?.trim() ?? "") !== "";
}

/** R-60a: the entry when pi-monitor is not loaded — the install line, the README recipe, and the job it would have run (placeholders for what was never created). */
function missingMonitor(item: LaunchArgs): string {
	const wouldRun = settleJob({ name: item.name?.trim() || "<name>", paneId: "<paneId>", tabId: "<tabId>", cwd: item.cwd?.trim() || "<cwd>", task: item.task?.trim() || item.taskRef?.trim() || "", topology: item.topology === "pane" ? "pane" : "tab" });
	return (
		`pi-monitor is not loaded in this pi (no \`monitor\` tool): nothing was launched for this item. ` +
		`Install it with \`${MONITOR_INSTALL}\` and restart pi (or /reload), then call herdr_delegate again. ` +
		`Recipe (README, herdr_delegate): herdr_launch without a task, then monitor(${JSON.stringify({ ...wouldRun.monitorArgs, command: "<settle job command, see README>" })}) with the real ids.`
	);
}

export async function delegate(client: HerdrClient, args: DelegateArgs, env: LaunchEnv, seam: MonitorSeam, opts: { herdrBin?: string; pollMs?: number } = {}): Promise<DelegateResult> {
	const tasks = Array.isArray(args.tasks) ? args.tasks : [];
	if (tasks.length === 0) throw HerdrToolsError.validation("herdr_delegate tasks", "al menos un item");
	const defaults = defaultsOf(args);
	const entries: DelegateEntry[] = [];
	for (const [index, raw] of tasks.entries()) {
		const item: LaunchArgs = { ...defaults, ...(raw ?? {}) };
		if (!hasTask(item)) {
			entries.push({ index, error: withoutPrefix(HerdrToolsError.validation(`herdr_delegate tasks[${index}]`, "task or taskRef required")) });
			continue;
		}
		if (!seam.hasMonitor) {
			entries.push({ index, error: missingMonitor(item) });
			continue;
		}
		entries.push(await delegateOne(client, item, index, env, seam, opts));
	}
	const ok = entries.filter((e) => e.taskId).length;
	const text = `${ok} de ${entries.length} encargos en marcha (el aviso de cada uno llega al asentar: SETTLED, sus últimas líneas, CLOSED).`;
	return { entries, text: [text, ...entries.map(line)].join("\n") };
}

function line(e: DelegateEntry): string {
	return e.error ? `${e.index}: ERROR — ${e.error}` : `${e.index}: ${e.name} (${e.paneId} · tab ${e.tabId}) job ${e.taskId}`;
}

/** One item on its own: launch (no prompt) → start the settle job; a job that does not start undoes the launch (R-60b). */
async function delegateOne(client: HerdrClient, item: LaunchArgs, index: number, env: LaunchEnv, seam: MonitorSeam, opts: { herdrBin?: string; pollMs?: number }): Promise<DelegateEntry> {
	let prepared: Awaited<ReturnType<typeof launchWithoutPrompt>> | undefined;
	try {
		prepared = await launchWithoutPrompt(client, item, env, "herdr_delegate");
		const job = settleJob({ name: prepared.name, paneId: prepared.created.paneId, tabId: prepared.created.tabId, cwd: prepared.plan.cwd, task: prepared.text, topology: prepared.plan.topology, herdrBin: opts.herdrBin, pollMs: opts.pollMs });
		const started = await seam.startJob(job.monitorArgs);
		if (started.isError || !started.taskId) {
			throw HerdrToolsError.validation("the settle job did not start", started.text.trim() || (started.taskId ? "" : "pi-monitor gave no taskId"));
		}
		return { index, name: prepared.name, ...prepared.created, cwd: prepared.plan.cwd, taskId: started.taskId };
	} catch (cause) {
		if (prepared) {
			// The launch stood and the job did not: undo it like a failed launch (always throws).
			try {
				await rollbackLaunch(client, env, prepared.record, cause, "herdr_delegate");
			} catch (rolled) {
				return { index, error: withoutPrefix(rolled) };
			}
		}
		return { index, error: withoutPrefix(cause) };
	}
}
