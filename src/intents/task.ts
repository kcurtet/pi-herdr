/**
 * The task handed to a launched agent — `herdr_launch`, `herdr_delegate` (spec §4.2): `task` (pasted text) and/or
 * `taskRef` (path to a reusable task file — e.g. docs/TASK-TEMPLATE.md filled
 * in). The file comes first; `task`, if present, is appended as "notas de esta
 * vez". Validated BEFORE any side effect: no herdr call happens until the task
 * is final.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { HerdrToolsError } from "../errors.ts";

export interface TaskInput {
	task?: string;
	taskRef?: string;
}

/** Task files are markdown: the natural separator for this run's notes. */
export const NOTES_HEADER = "\n\n## Notas de esta vez\n";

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
		throw HerdrToolsError.validation(`${what} task`, "hace falta `task` (texto del encargo) o `taskRef` (path al fichero del encargo)");
	}
	// "" or whitespace = no ref (a task alone is a valid input; resolve(cwd, "") would be EISDIR)
	if (!ref) return notes as string;
	// `~/` is expanded; everything else is relative to the ORCHESTRATOR's cwd (the path is its own), not the agent's.
	const expanded = ref === "~" || ref.startsWith("~/") ? resolve(env.home ?? homedir(), ref.slice(2)) : ref;
	const path = resolve(cwd, expanded);
	let base: string;
	try {
		base = readFileSync(path, "utf8").trim();
	} catch (err) {
		throw HerdrToolsError.validation(`${what} taskRef`, `ilegible (${path}): ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!base) throw HerdrToolsError.validation(`${what} taskRef`, `vacío (${path}) — el encargo no puede quedar vacío`);
	return notes ? `${base}${NOTES_HEADER}${notes}` : base;
}

/** Longest launch title (spec §6.1): the first non-empty line of the task, cut here. */
const TITLE_MAX_CHARS = 80;

export function taskTitle(task: string): string {
	return (task.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, TITLE_MAX_CHARS);
}

/** The agent's working directory must exist before anything is created in it. `what` labels the error (the tool that asked). */
export function assertDirectory(cwd: string, what = "herdr_launch"): void {
	let ok = false;
	try {
		ok = statSync(cwd).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) throw HerdrToolsError.validation(`${what} cwd`, `${cwd} no es un directorio existente`);
}
