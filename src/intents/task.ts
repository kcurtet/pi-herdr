/**
 * The task handed to a launched agent — `herdr_launch`, `herdr_agent` (spec §4.2): `task` (pasted text) and/or
 * `taskRef` (path to a reusable task file — e.g. docs/TASK-TEMPLATE.md filled
 * in). The file comes first; `task`, if present, is appended as "notas de esta
 * vez". Validated BEFORE any side effect: no herdr call happens until the task
 * is final.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { HerdrToolsError } from "../errors.ts";

/** NUT-49: a task file (and, NUT-247, an `appendSystemPrompt` file) larger than this is refused — the whole text goes into the launch record and the child's context. */
const TASK_REF_MAX_BYTES = 64 * 1024;

export interface TaskInput {
	task?: string;
	taskRef?: string;
}

/** Task files are markdown: the natural separator for this run's notes. */
export const NOTES_HEADER = "\n\n## Notes of this run\n";

export interface TaskEnv {
	/** The orchestrator's cwd: relative paths are its own, not the agent's. */
	cwd: string;
	/** `$HOME` of the orchestrator, for `~/…`. Defaults to this process's home. */
	home?: string;
}

export function effectiveTask(input: TaskInput, env: TaskEnv, what = "herdr_launch"): string {
	const cwd = env.cwd;
	const notes = input.task?.trim();
	const ref = input.taskRef?.trim();
	if (!ref && !notes) {
		throw HerdrToolsError.validation(`${what} task`, "either `task` (the task's text) or `taskRef` (path to the task file) is required");
	}
	// "" or whitespace = no ref (a task alone is a valid input; resolve(cwd, "") would be EISDIR)
	if (!ref) return notes as string;
	// `~/` is expanded; everything else is relative to the ORCHESTRATOR's cwd (the path is its own), not the agent's.
	const expanded = ref === "~" || ref.startsWith("~/") ? resolve(env.home ?? homedir(), ref.slice(2)) : ref;
	const path = resolve(cwd, expanded);
	let base: string;
	try {
		base = readTaskFile(path, `${what} taskRef`).trim();
	} catch (err) {
		if (err instanceof HerdrToolsError) throw err;
		throw HerdrToolsError.validation(`${what} taskRef`, `unreadable (${path}): ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!base) throw HerdrToolsError.validation(`${what} taskRef`, `empty (${path}) — the task cannot be empty`);
	return notes ? `${base}${NOTES_HEADER}${notes}` : base;
}

/** The KiB a byte count rounds up to: 65 KiB and one byte over the limit reads «65 KiB», never «64». */
function kib(bytes: number): number {
	return Math.ceil(bytes / 1024);
}

/**
 * NUT-49: the text of a task file — readable text, and not a huge one. The size is judged from the stat first, the
 * bytes are read only once it passes (a giant file is never loaded; the read's own length is checked again). Then a
 * byte 0 refuses the file (text never carries U+0000: a BOM-less UTF-16 file would otherwise decode «as text» with
 * interleaved NULs), and the bytes are decoded as UTF-8, fatally: a binary or a legacy encoding is refused naming
 * the encoding instead of being sent as garbage. Both refusals are validation errors of `what` — `… taskRef`, or
 * `… appendSystemPrompt` for the file form of that parameter (NUT-247: the one guarded read for both) — thrown before
 * any pane or worktree exists.
 */
export function readTaskFile(path: string, what: string, hint = "pass the essentials in task"): string {
	const tooBig = (bytes: number): never => {
		throw HerdrToolsError.validation(what, `\`${path}\` is ${kib(bytes)} KiB; the limit is 64 KiB — ${hint}`);
	};
	const file = statSync(path);
	if (file.isFile() && file.size > TASK_REF_MAX_BYTES) tooBig(file.size);
	const bytes = readFileSync(path);
	if (bytes.length > TASK_REF_MAX_BYTES) tooBig(bytes.length);
	const notText = (): never => {
		throw HerdrToolsError.validation(what, `\`${path}\` is not UTF-8 text (readable text only: UTF-8, at most 64 KiB)`);
	};
	try {
		if (bytes.includes(0)) notText();
		// A UTF-8 BOM is not content: TextDecoder strips it, so the task starts at the first character.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch (err) {
		if (err instanceof HerdrToolsError) throw err;
		return notText();
	}
}

/** The agent's working directory must exist before anything is created in it. `what` labels the error (the tool that asked). */
export function assertDirectory(cwd: string, what = "herdr_launch"): void {
	let ok = false;
	try {
		ok = statSync(cwd).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) throw HerdrToolsError.validation(`${what} cwd`, `${cwd} is not an existing directory`);
}
