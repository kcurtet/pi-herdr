import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPiArgs } from "../src/piargs.ts";
import type { ResourceDirs } from "../src/resources.ts";
import type { ResolvedDefaults } from "../src/config.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dirs(withState: boolean): ResourceDirs {
	const base = mkdtempSync(join(tmpdir(), "pi-dispatch-args-"));
	tmpDirs.push(base);
	const d: ResourceDirs = {
		piSkills: join(base, "skills"),
		agentsSkills: join(base, "agents-skills"),
		extensions: join(base, "extensions"),
		settingsJson: join(base, "settings.json"),
		stateExt: join(base, "extensions", "herdr-agent-state.ts"),
		npmNodeModules: join(base, "npm"),
		gitRoot: join(base, "git"),
	};
	mkdirSync(join(d.piSkills, "a"), { recursive: true });
	writeFileSync(join(d.piSkills, "a", "SKILL.md"), "a");
	mkdirSync(d.extensions, { recursive: true });
	writeFileSync(join(d.extensions, "loc.ts"), "// loc");
	writeFileSync(d.settingsJson, "{}");
	if (withState) writeFileSync(d.stateExt, "// state");
	return d;
}

function r(over: Partial<ResolvedDefaults>): ResolvedDefaults {
	return {
		skills: false,
		extensions: false,
		topology: "tab",
		kind: "pi",
		keepOpen: false,
		worktree: false,
		board: "on", // spec 007 D6: board viaja por el pipeline de defaults
		contextFiles: false, // spec 008 D1: default limpio
		appendSystemPrompt: undefined, // spec 008 D2: builtin ausente (key explícita para mergeInput)
		backend: "auto", // spec 009 D2: builtin auto
		...over,
	};
}

describe("buildPiArgs", () => {
	it("default: --no-skills --no-extensions + exención de estado", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({}), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
	it("skills:true → sin flags de skills", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ skills: true }), d)).toEqual(["--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
	it("extensions:true → sin flags de extensions (ni exención)", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ extensions: true }), d)).toEqual(["--no-skills", "--no-context-files"]);
	});
	it("skills lista → --no-skills + --skill por ítem resuelto", () => {
		const d = dirs(true);
		const p = join(d.piSkills, "a", "SKILL.md");
		expect(buildPiArgs(r({ skills: ["a", p] }), d)).toEqual(["--no-skills", "--skill", p, "--skill", p, "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
	it("extensions lista → --no-extensions + -e por ítem + exención al final; builtin pasa", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ extensions: ["loc", "builtin:x"] }), d)).toEqual([
			"--no-skills",
			"--no-extensions",
			"-e",
			join(d.extensions, "loc.ts"),
			"-e",
			"builtin:x",
			"-e",
			d.stateExt,
			"--no-context-files",
		]);
	});
	it("extensions lista que YA contiene stateExt → un solo -e para él", () => {
		const d = dirs(true);
		const args = buildPiArgs(r({ extensions: [d.stateExt] }), d);
		const count = args.filter((a) => a === d.stateExt).length;
		expect(count).toBe(1);
		// sigue habiendo --no-extensions y un único -e por item
		expect(args).toContain("--no-extensions");
	});

	it("stateExt ausente → sin -e de exención", () => {
		const d = dirs(false);
		expect(buildPiArgs(r({}), d)).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
	});
	it("nombre de skill irresoluble → throw", () => {
		const d = dirs(true);
		expect(() => buildPiArgs(r({ skills: ["zzz"] }), d)).toThrow(/zzz/);
	});
	it("extensión irresoluble → throw", () => {
		const d = dirs(true);
		expect(() => buildPiArgs(r({ extensions: ["zzz"] }), d)).toThrow(/zzz/);
	});
});

describe("buildPiArgs — auto-exención de pi-dispatch en hijos (spec 005 D2b)", () => {
	it("exemptExtensions con extensions false → -e pi-dispatch tras la de estado", () => {
		const d = dirs(true);
		mkdirSync(join(d.extensions, "pi-dispatch"), { recursive: true });
		writeFileSync(join(d.extensions, "pi-dispatch", "index.ts"), "// herdr");
		expect(buildPiArgs(r({}), d, { exemptExtensions: ["pi-dispatch"] })).toEqual([
			"--no-skills",
			"--no-extensions",
			"-e",
			d.stateExt,
			"-e",
			join(d.extensions, "pi-dispatch", "index.ts"),
			"--no-context-files",
		]);
	});
	it("extensions lista + exempt → dedup si el usuario ya la pidió", () => {
		const d = dirs(true);
		const entry = join(d.extensions, "pi-dispatch", "index.ts");
		mkdirSync(join(d.extensions, "pi-dispatch"), { recursive: true });
		writeFileSync(entry, "// herdr");
		const args = buildPiArgs(r({ extensions: ["pi-dispatch"] }), d, { exemptExtensions: ["pi-dispatch"] });
		expect(args.filter((a) => a === entry).length).toBe(1);
		// sigue siendo el último -e: tras él solo va el flag de context files (spec 008 D1)
		expect(args.slice(-2)).toEqual([entry, "--no-context-files"]);
	});
	it("extensions:true → SIN exención (herencia natural, intacto)", () => {
		const d = dirs(true);
		mkdirSync(join(d.extensions, "pi-dispatch"), { recursive: true });
		writeFileSync(join(d.extensions, "pi-dispatch", "index.ts"), "// herdr");
		expect(buildPiArgs(r({ extensions: true }), d, { exemptExtensions: ["pi-dispatch"] })).toEqual(["--no-skills", "--no-context-files"]);
	});
	it("exempt irresoluble (no instalado) → se omite en silencio", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({}), d, { exemptExtensions: ["pi-dispatch"] })).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
	it("sin opts → args idénticos a hoy (regresión)", () => {
		const d = dirs(true);
		mkdirSync(join(d.extensions, "pi-dispatch"), { recursive: true });
		writeFileSync(join(d.extensions, "pi-dispatch", "index.ts"), "// herdr");
		expect(buildPiArgs(r({}), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
});

describe("buildPiArgs — contextFiles (spec 008 D1)", () => {
	it("contextFiles false → --no-context-files tras las extensiones", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ contextFiles: false }), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files"]);
	});
	it("contextFiles true → sin flag (discovery nativo)", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ contextFiles: true }), d)).toEqual(["--no-skills", "--no-extensions", "-e", d.stateExt]);
	});
});

describe("buildPiArgs — appendSystemPrompt (spec 008 D2)", () => {
	it("appendSystemPrompt → --append-system-prompt <valor> al final", () => {
		const d = dirs(true);
		expect(buildPiArgs(r({ appendSystemPrompt: "Eres un revisor meticuloso" }), d)).toEqual(
			["--no-skills", "--no-extensions", "-e", d.stateExt, "--no-context-files", "--append-system-prompt", "Eres un revisor meticuloso"]);
	});
	it("appendSystemPrompt ausente → sin flag", () => {
		const d = dirs(true);
		const args = buildPiArgs(r({}), d);
		expect(args).not.toContain("--append-system-prompt");
	});
	it("composición: contextFiles true + append → ambos flags", () => {
		const d = dirs(true);
		const args = buildPiArgs(r({ contextFiles: true, appendSystemPrompt: "x" }), d);
		expect(args).not.toContain("--no-context-files");
		expect(args.slice(-2)).toEqual(["--append-system-prompt", "x"]);
	});
});
