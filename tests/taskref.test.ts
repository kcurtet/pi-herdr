import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { effectiveTask } from "../src/taskref.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function cwdWithFile(content: string, name = "encargo.md"): { cwd: string; path: string } {
	const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-taskref-"));
	tmpDirs.push(cwd);
	const path = join(cwd, name);
	writeFileSync(path, content);
	return { cwd, path };
}

describe("effectiveTask — task / taskRef", () => {
	it("sin task ni taskRef → error que nombra ambas; task vacía sola también", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-taskref-"));
		tmpDirs.push(cwd);
		expect(() => effectiveTask({}, cwd)).toThrow(/task.*taskRef/);
		expect(() => effectiveTask({ task: "   " }, cwd)).toThrow(/task.*taskRef/);
	});

	it("taskRef solo → el CONTENIDO del fichero es el encargo (trimado)", () => {
		const { cwd, path } = cwdWithFile("## Encargo: clips SEGA\n\nObjetivo: …\n\n");
		expect(effectiveTask({ taskRef: path }, cwd)).toBe("## Encargo: clips SEGA\n\nObjetivo: …");
	});

	it("task + taskRef → fichero primero, task después como «notas de esta vez»", () => {
		const { cwd, path } = cwdWithFile("Encargo base.");
		expect(effectiveTask({ taskRef: path, task: " Esta vez: juego = SEGA. " }, cwd)).toBe(
			"Encargo base.\n\n## Notas de esta vez\nEsta vez: juego = SEGA.",
		);
	});

	it("task en blanco con taskRef → solo el fichero (sin bloque de notas vacío)", () => {
		const { cwd, path } = cwdWithFile("Encargo base.");
		expect(effectiveTask({ taskRef: path, task: "  " }, cwd)).toBe("Encargo base.");
	});

	it("path relativo → resuelto contra el cwd del orquestador; absoluto intacto", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-taskref-"));
		tmpDirs.push(cwd);
		mkdirSync(join(cwd, "dispatch"));
		writeFileSync(join(cwd, "dispatch", "fabrica-clips.md"), "Encargo por referencia.");
		expect(effectiveTask({ taskRef: "dispatch/fabrica-clips.md" }, cwd)).toBe("Encargo por referencia.");
		expect(effectiveTask({ taskRef: join(cwd, "dispatch", "fabrica-clips.md") }, "/otro/lado")).toBe("Encargo por referencia.");
	});

	it("fichero inexistente → error claro con el path; directorio o ilegible → error claro", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-taskref-"));
		tmpDirs.push(cwd);
		const missing = join(cwd, "no-existe.md");
		expect(() => effectiveTask({ taskRef: missing }, cwd)).toThrow(/taskRef.*no-existe\.md/);
		mkdirSync(join(cwd, "dir"));
		expect(() => effectiveTask({ taskRef: join(cwd, "dir") }, cwd)).toThrow(/taskRef/);
	});

	it("`~/...` se expande al home (el LLM copia el ejemplo de la descripción tal cual)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pd-taskref-"));
		try {
			const home = join(dir, "home");
			mkdirSync(home);
			writeFileSync(join(home, "encargo.md"), "## Encargo\npor home\n");
			const old = process.env.HOME;
			process.env.HOME = home;
			try {
				expect(effectiveTask({ taskRef: "~/encargo.md" }, join(dir, "cwd"))).toBe("## Encargo\npor home");
			} finally {
				process.env.HOME = old;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("taskRef vacío (\"\") con task válida → es la task, no un EISDIR confuso", () => {
		expect(effectiveTask({ task: "hazlo", taskRef: ""   }, tmpdir())).toBe("hazlo");
		expect(effectiveTask({ task: "hazlo", taskRef: "  " }, tmpdir())).toBe("hazlo");
	});

	it("fichero vacío o solo whitespace → error (no se despacha un encargo vacío en silencio)", () => {
		for (const content of ["", "  \n\n"]) {
			const { cwd, path } = cwdWithFile(content);
			expect(() => effectiveTask({ taskRef: path, task: "notas" }, cwd)).toThrow(/taskRef.*vac/);
		}
	});
});
