import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfigWithFallback, loadDefaults, loadRawDefaults, mergeInput, saveDefaults, type DispatchDefaults } from "../src/config.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpPath(): string {
	const d = mkdtempSync(join(tmpdir(), "pi-herdr-cfg-"));
	tmpDirs.push(d);
	return join(d, "pi-herdr.json");
}

/** Par de paths nueva/legacy en el mismo dir (spec 009 D3). */
function tmpPair(): { newPath: string; legacyPath: string } {
	const d = mkdtempSync(join(tmpdir(), "pi-herdr-cfg-"));
	tmpDirs.push(d);
	return { newPath: join(d, "pi-dispatch.json"), legacyPath: join(d, "pi-herdr.json") };
}

describe("loadDefaults", () => {
	it("fichero inexistente → {} sin warnings", () => {
		const r = loadDefaults(join(tmpPath(), "..", "no-existe.json"));
		expect(r).toEqual({ defaults: {}, warnings: [], dagr: { enabled: true, children: true, origin: { enabled: "builtin", children: "builtin" } } });
	});
	it("JSON roto → warning, nunca throw", () => {
		const p = tmpPath();
		saveDefaults(p, { keepOpen: true });
		writeFileSync(p, "{broken");
		const r = loadDefaults(p);
		expect(r.defaults).toEqual({});
		expect(r.warnings.length).toBe(1);
	});
	it("valores no válidos → warning y se ignoran; válidos pasan", () => {
		const p = tmpPath();
		writeFileSync(
			p,
			JSON.stringify({
				defaults: { topology: "x", kind: 5, keepOpen: true, skills: ["a"], extensions: false, worktree: "si" },
			}),
		);
		const r = loadDefaults(p);
		expect(r.defaults).toEqual({ keepOpen: true, skills: ["a"], extensions: false });
		expect(r.warnings.join(" ")).toMatch(/topology/);
		expect(r.warnings.join(" ")).toMatch(/kind/);
		expect(r.warnings.join(" ")).toMatch(/worktree/);
	});
});

describe("loadRawDefaults — defaults crudos sin filtrar (M2)", () => {
	it("devuelve el fichero tal cual: inválidas y desconocidas incluidas", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { topology: "Matrix", kind: "claude", future: 42, skills: true } }));
		expect(loadRawDefaults(p)).toEqual({ topology: "Matrix", kind: "claude", future: 42, skills: true });
	});
	it("fichero inexistente, ilegible o sin defaults → {}", () => {
		expect(loadRawDefaults(join(tmpPath(), "..", "no-existe.json"))).toEqual({});
		const p = tmpPath();
		writeFileSync(p, "{broken");
		expect(loadRawDefaults(p)).toEqual({});
		const p2 = tmpPath();
		writeFileSync(p2, JSON.stringify({ otra: "cosa" }));
		expect(loadRawDefaults(p2)).toEqual({});
	});
});

describe("saveDefaults / roundtrip", () => {
	it("guarda exacto (tab, newline) y load lo recupera", () => {
		const p = tmpPath();
		const d: DispatchDefaults = { skills: true, extensions: ["pi-monitor"], topology: "pane", kind: "pi", keepOpen: false, worktree: true };
		saveDefaults(p, d);
		expect(readFileSync(p, "utf8").endsWith("\n")).toBe(true);
		const { defaults, warnings, dagr } = loadDefaults(p);
		expect(defaults).toEqual(d);
		expect(warnings).toEqual([]);
		expect(dagr).toEqual({ enabled: true, children: true, origin: { enabled: "builtin", children: "builtin" } });
	});
	it("save vacía = reset total", () => {
		const p = tmpPath();
		saveDefaults(p, { keepOpen: true });
		saveDefaults(p, {});
		expect(loadDefaults(p).defaults).toEqual({});
	});
});

describe("mergeInput — param > config > builtin", () => {
	it("sin param ni config → builtin defaults", () => {
		const r = mergeInput({}, {});
		expect(r).toEqual({ skills: false, extensions: false, topology: "tab", kind: "pi", keepOpen: false, worktree: false, board: "on", contextFiles: false, backend: "auto" });
	});
	it("config llena keys sin param", () => {
		const r = mergeInput({}, { skills: true, topology: "pane", worktree: true });
		expect(r.skills).toBe(true);
		expect(r.topology).toBe("pane");
		expect(r.worktree).toBe(true);
		expect(r.extensions).toBe(false); // builtin
	});
	it("param explícito gana por key, incluso [] y false", () => {
		const r = mergeInput({ skills: ["a"], extensions: false, topology: "tab" }, { skills: true, extensions: ["x"], topology: "pane" });
		expect(r.skills).toEqual(["a"]);
		expect(r.extensions).toBe(false);
		expect(r.topology).toBe("tab");
	});
	it("param [] cuenta como explícito → false", () => {
		const r = mergeInput({ skills: [] }, { skills: ["a"] });
		expect(r.skills).toEqual([]);
	});
});

describe("loadDefaults — board (spec 007 D6)", () => {
	it("board on|off pasan; valor inválido → warning y descarte", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { board: "off" } }));
		expect(loadDefaults(p).defaults).toEqual({ board: "off" });
		const p2 = tmpPath();
		writeFileSync(p2, JSON.stringify({ defaults: { board: "si" } }));
		const r = loadDefaults(p2);
		expect(r.defaults).toEqual({});
		expect(r.warnings.join(" ")).toMatch(/board/);
	});

	it("builtin board = \"on\" (D6 default); config pisa", () => {
		expect(mergeInput({}, {}).board).toBe("on");
		expect(mergeInput({}, { board: "off" }).board).toBe("off");
	});
});

describe("loadDefaults — contextFiles (spec 008 D1)", () => {
	it("contextFiles boolean pasa; inválido → warning y descarte", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { contextFiles: true } }));
		expect(loadDefaults(p).defaults).toEqual({ contextFiles: true });
		const p2 = tmpPath();
		writeFileSync(p2, JSON.stringify({ defaults: { contextFiles: "si" } }));
		const r = loadDefaults(p2);
		expect(r.defaults).toEqual({});
		expect(r.warnings.join(" ")).toMatch(/contextFiles/);
	});

	it("mergeInput contextFiles: config sin param → true; param false gana", () => {
		expect(mergeInput({}, { contextFiles: true }).contextFiles).toBe(true);
		expect(mergeInput({ contextFiles: false }, { contextFiles: true }).contextFiles).toBe(false);
	});
});

describe("loadDefaults — appendSystemPrompt (spec 008 D2)", () => {
	it("string no vacío pasa; vacío/whitespace → warning y descarte", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { appendSystemPrompt: "texto" } }));
		expect(loadDefaults(p).defaults).toEqual({ appendSystemPrompt: "texto" });
		for (const v of ["", "   "]) {
			const p2 = tmpPath();
			writeFileSync(p2, JSON.stringify({ defaults: { appendSystemPrompt: v } }));
			const r = loadDefaults(p2);
			expect(r.defaults).toEqual({});
			expect(r.warnings.join(" ")).toMatch(/appendSystemPrompt/);
		}
	});

	it("mergeInput appendSystemPrompt: param ausente + config set → config; param gana; builtin ausente", () => {
		// BUILTIN lleva la key explícita undefined (mergeInput itera Object.keys):
		// sin ella la config JAMÁS aplicaría
		expect(mergeInput({}, { appendSystemPrompt: "cfg" }).appendSystemPrompt).toBe("cfg");
		expect(mergeInput({ appendSystemPrompt: "param" }, { appendSystemPrompt: "cfg" }).appendSystemPrompt).toBe("param");
		expect(mergeInput({}, {}).appendSystemPrompt).toBeUndefined();
	});
});

describe("loadDefaults — backend (spec 009 D2)", () => {
	it("auto|herdr|local pasan validate; inválido → warning y descarte", () => {
		for (const v of ["auto", "herdr", "local"] as const) {
			const p = tmpPath();
			writeFileSync(p, JSON.stringify({ defaults: { backend: v } }));
			expect(loadDefaults(p).defaults).toEqual({ backend: v });
		}
		const p2 = tmpPath();
		writeFileSync(p2, JSON.stringify({ defaults: { backend: "x" } }));
		const r = loadDefaults(p2);
		expect(r.defaults).toEqual({});
		expect(r.warnings.join(" ")).toMatch(/backend/);
	});

	it("builtin backend = 'auto' (D2); config pisa; mergeInput lo resuelve", () => {
		expect(mergeInput({}, {}).backend).toBe("auto");
		expect(mergeInput({}, { backend: "herdr" }).backend).toBe("herdr");
		expect(mergeInput({}, { backend: "local" }).backend).toBe("local");
	});
});

describe("loadDefaults — tiers (niveles de agente)", () => {
	it("mapa parcial pasa validado tal cual, sin warnings (el merge con builtin va en mergeTiers)", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { tiers: { fast: { model: "zai/glm-5.3-flash", thinking: "off" } } } }));
		const r = loadDefaults(p);
		expect(r.defaults).toEqual({ tiers: { fast: { model: "zai/glm-5.3-flash", thinking: "off" } } });
		expect(r.warnings).toEqual([]);
	});
	it("tier desconocido / thinking inválido / model vacío → warning por campo y descarte; lo válido pasa", () => {
		const p = tmpPath();
		writeFileSync(
			p,
			JSON.stringify({
				defaults: { tiers: { bogus: { model: "x" }, fast: { thinking: "turbo", model: "   " }, frontier: { model: "zai/glm-5.4" } } },
			}),
		);
		const r = loadDefaults(p);
		expect(r.defaults).toEqual({ tiers: { fast: {}, frontier: { model: "zai/glm-5.4" } } });
		const w = r.warnings.join("\n");
		expect(w).toMatch(/tiers: tier desconocido "bogus"/);
		expect(w).toMatch(/tiers\.fast\.thinking/);
		expect(w).toMatch(/tiers\.fast\.model/);
	});
	it("tiers que no es objeto, o un tier que no es objeto → warning y descarte", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { tiers: "fast" } }));
		const r = loadDefaults(p);
		expect(r.defaults).toEqual({});
		expect(r.warnings.join("\n")).toMatch(/tiers/);
		const p2 = tmpPath();
		writeFileSync(p2, JSON.stringify({ defaults: { tiers: { fast: "zai/x" } } }));
		const r2 = loadDefaults(p2);
		expect(r2.defaults).toEqual({});
		expect(r2.warnings.join("\n")).toMatch(/tiers\.fast/);
	});
});

describe("loadConfigWithFallback — migración legacy (spec 009 D3)", () => {
	it("solo legacy → hereda defaults y flags dagr; CERO escritura (legacy intacto, nuevo no se crea)", () => {
		const { newPath, legacyPath } = tmpPair();
		const legacyRaw = JSON.stringify({ defaults: { skills: true }, herdr_dagr: false, herdr_dagr_children: true });
		writeFileSync(legacyPath, legacyRaw);
		const r = loadConfigWithFallback(newPath, legacyPath);
		expect(r.defaults).toEqual({ skills: true });
		expect(r.warnings).toEqual([]);
		expect(r.dagr).toMatchObject({ enabled: false, children: true });
		expect(readFileSync(legacyPath, "utf8")).toBe(legacyRaw); // lectura pura
		expect(existsSync(newPath)).toBe(false); // jamás se auto-escribe el nuevo
	});

	it("ambos → nuevo gana + warning exacto de legacy ignorada", () => {
		const { newPath, legacyPath } = tmpPair();
		writeFileSync(legacyPath, JSON.stringify({ defaults: { kind: "claude" } }));
		saveDefaults(newPath, { kind: "codex", topology: "pane" });
		const r = loadConfigWithFallback(newPath, legacyPath);
		expect(r.defaults).toEqual({ kind: "codex", topology: "pane" });
		expect(r.warnings).toContain("config legacy pi-herdr.json ignorada");
	});

	it("solo nuevo → loadDefaults(new) sin warning de legacy", () => {
		const { newPath, legacyPath } = tmpPair();
		saveDefaults(newPath, { keepOpen: true });
		const r = loadConfigWithFallback(newPath, legacyPath);
		expect(r.defaults).toEqual({ keepOpen: true });
		expect(r.warnings).toEqual([]);
	});

	it("ninguno → {} sin warnings (loadDefaults del nuevo inexistente)", () => {
		const { newPath, legacyPath } = tmpPair();
		const r = loadConfigWithFallback(newPath, legacyPath);
		expect(r).toEqual({ defaults: {}, warnings: [], dagr: { enabled: true, children: true, origin: { enabled: "builtin", children: "builtin" } } });
	});

	it("legacy corrupto → mismo tratamiento que hoy (warning, ignora)", () => {
		const { newPath, legacyPath } = tmpPair();
		writeFileSync(legacyPath, "{broken");
		const r = loadConfigWithFallback(newPath, legacyPath);
		expect(r.defaults).toEqual({});
		expect(r.warnings.length).toBe(1);
	});
});

describe("loadDefaults — flags dagr (spec 005 D5)", () => {
	it("sin claves → enabled/children true (on por defecto)", () => {
		const p = tmpPath();
		expect(loadDefaults(p).dagr).toMatchObject({ enabled: true, children: true });
	});
	it("herdr_dagr:false apaga; herdr_dagr_children:false quita la exención", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: {}, herdr_dagr: false, herdr_dagr_children: false }));
		expect(loadDefaults(p).dagr).toMatchObject({ enabled: false, children: false });
	});
	it("valores no boolean → warning + default true", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: {}, herdr_dagr: "no", herdr_dagr_children: 3 }));
		const { dagr, warnings } = loadDefaults(p);
		expect(dagr).toMatchObject({ enabled: true, children: true });
		expect(warnings.join("\n")).toMatch(/herdr_dagr/);
		expect(warnings.join("\n")).toMatch(/herdr_dagr_children/);
	});
	it("defaults existentes siguen intactos junto a los flags", () => {
		const p = tmpPath();
		writeFileSync(p, JSON.stringify({ defaults: { topology: "pane" }, herdr_dagr: false }));
		const { defaults, dagr } = loadDefaults(p);
		expect(defaults).toEqual({ topology: "pane" });
		expect(dagr.enabled).toBe(false);
	});
});
