/**
 * Encargo efectivo del dispatch: `task` (texto pegado) y/o `taskRef` (fichero
 * de encargo reutilizable — p.ej. docs/TASK-TEMPLATE.md relleno en el repo).
 * El fichero va primero; `task`, si viene, son las «notas de esta vez».
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface TaskInput {
	task?: string;
	taskRef?: string;
}

/** Los encargos por referencia son markdown: separador natural para las notas. */
const NOTES_HEADER = "\n\n## Notas de esta vez\n";

/** Valida y compone el encargo ANTES de cualquier side effect (ninguna llamada herdr). */
export function effectiveTask(input: TaskInput, cwd: string): string {
	const notes = input.task?.trim();
	const ref = input.taskRef?.trim();
	if (!ref && !notes) {
		throw new Error("pi-dispatch: hace falta `task` (texto del encargo) o `taskRef` (path al fichero del encargo)");
	}
	if (ref === undefined) return notes!;
	// relativo al cwd del ORQUESTADOR (el path es suyo), no al del agente
	const path = resolve(cwd, ref);
	let base: string;
	try {
		base = readFileSync(path, "utf8").trim();
	} catch (err) {
		throw new Error(`pi-dispatch: taskRef ilegible (${path}): ${(err as Error).message}`, { cause: err });
	}
	if (!base) throw new Error(`pi-dispatch: taskRef vacío (${path}) — el encargo no puede quedar vacío`);
	return notes ? `${base}${NOTES_HEADER}${notes}` : base;
}
