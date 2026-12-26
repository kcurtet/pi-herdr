import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	allConfigKeys,
	BUILTIN,
	configCompletions,
	configPaths,
	CONFIG_KEYS,
	formatConfigStatus,
	loadConfig,
	mergeInput,
	parseConfigKey,
	parseConfigValue,
	readRawConfig,
	saveConfig,
	validateConfig,
	withConfigValue,
	withoutConfigKey,
	type ResourceNames,
} from "../src/config.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A temporary pi agent dir with its `extensions-config/` directory. */
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr39-config-"));
	tmpDirs.push(dir);
	mkdirSync(join(dir, "extensions-config"), { recursive: true });
	return dir;
}

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe("loadConfig: herdr-tools.json", () => {
	it("sin fichero (ni legacy) → sin defaults, sin avisos; el path es extensions-config/herdr-tools.json bajo el agentDir", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		expect(path).toBe(join(dir, "extensions-config", "herdr-tools.json"));
		expect(legacyPath).toBe(join(dir, "extensions-config", "pi-dispatch.json"));
		expect(loadConfig({ agentDir: dir })).toEqual({ defaults: {}, warnings: [], path });
	});

	it("fichero plano válido → todas las keys, ningún aviso; recargado en cada llamada (editado a mano → visible sin reiniciar)", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		writeFileSync(path, JSON.stringify({ topology: "pane", skills: ["a", "b"], extensions: true, kind: "pi", keepOpen: true, worktree: false, contextFiles: true, appendSystemPrompt: "sé breve", tiers: { fast: { model: "zai/glm-5.3-flash" }, frontier: { thinking: "max" } } }));
		expect(loadConfig({ agentDir: dir })).toEqual({
			defaults: { topology: "pane", skills: ["a", "b"], extensions: true, kind: "pi", keepOpen: true, worktree: false, contextFiles: true, appendSystemPrompt: "sé breve", tiers: { fast: { model: "zai/glm-5.3-flash" }, frontier: { thinking: "max" } } },
			warnings: [],
			path,
		});
		writeFileSync(path, JSON.stringify({ topology: "workspace" }));
		expect(loadConfig({ agentDir: dir }).defaults).toEqual({ topology: "workspace" }); // no cache
	});

	it("valores inválidos → descartados con aviso que nombra la key; el resto se aplica", () => {
		const { defaults, warnings } = validateConfig({ topology: "window", keepOpen: "yes", skills: [""], extensions: 3, kind: "", contextFiles: "true", appendSystemPrompt: "  ", tiers: "fast", worktree: true }, (key) => `${key}: clave desconocida — se ignora`);
		expect(defaults).toEqual({ worktree: true });
		expect(warnings).toEqual([
			'skills: valor no válido ([""]; true | false | lista de nombres) — se ignora',
			"extensions: valor no válido (3; true | false | lista de nombres) — se ignora",
			'topology: "window" no válido (tab|pane|workspace) — se ignora',
			'kind: valor no válido ("") — se ignora',
			'keepOpen: valor no válido ("yes"; true | false) — se ignora',
			'contextFiles: valor no válido ("true"; true | false) — se ignora',
			'appendSystemPrompt: valor no válido ("  ") — se ignora',
			"tiers: valor no válido (se espera {frontier|standard|fast: {model?, thinking?}}) — se ignora",
		]);
	});

	it("tiers: cada campo inválido se descarta por separado y el resto del mapa se mantiene", () => {
		const { defaults, warnings } = validateConfig({ tiers: { turbo: { model: "x" }, fast: { model: "", thinking: "ultra" }, frontier: "high", standard: { model: "zai/glm-5.4", thinking: "off" } } }, () => "");
		expect(defaults).toEqual({ tiers: { fast: {}, standard: { model: "zai/glm-5.4", thinking: "off" } } });
		expect(warnings).toEqual([
			'tiers: tier desconocido "turbo" (frontier|standard|fast) — se ignora',
			'tiers.fast.model: valor no válido ("") — se ignora',
			'tiers.fast.thinking: valor no válido ("ultra"; off|minimal|low|medium|high|xhigh|max) — se ignora',
			"tiers.frontier: valor no válido (se espera {model?, thinking?}) — se ignora",
		]);
	});

	it("claves fuera de la lista → aviso y se ignoran (nunca rompen el despacho)", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		writeFileSync(path, JSON.stringify({ topology: "pane", backend: "herdr", board: "off", lo_que_sea: 1 }));
		const loaded = loadConfig({ agentDir: dir });
		expect(loaded.defaults).toEqual({ topology: "pane" });
		expect(loaded.warnings).toEqual(["backend: clave desconocida — se ignora", "board: clave desconocida — se ignora", "lo_que_sea: clave desconocida — se ignora"]);
	});

	it("JSON ilegible → aviso con el motivo, defaults vacíos; un array también", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		writeFileSync(path, "{ topology: ");
		expect(loadConfig({ agentDir: dir }).warnings[0]).toMatch(/^config ilegible \(.*herdr-tools\.json\) — se ignora: /);
		writeFileSync(path, "[1, 2]");
		expect(loadConfig({ agentDir: dir }).warnings).toEqual([`config ilegible (${path}): no es un objeto JSON — se ignora`]);
	});
});

describe("loadConfig: migración del legacy pi-dispatch.json", () => {
	it("solo el legacy → se lee UNA vez, se escribe herdr-tools.json con las keys válidas (sin backend/board/flags dagr), el legacy queda renombrado a .migrada; aviso de migración", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(legacyPath, JSON.stringify({ defaults: { topology: "pane", keepOpen: true, backend: "herdr", board: "off", tiers: { fast: { model: "zai/glm-5.3-flash" } } }, herdr_dagr: false, herdr_dagr_children: true }, null, "\t"));
		const first = loadConfig({ agentDir: dir });
		expect(first.defaults).toEqual({ topology: "pane", keepOpen: true, tiers: { fast: { model: "zai/glm-5.3-flash" } } });
		expect(first.warnings).toEqual([
			"backend: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			"board: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			"herdr_dagr: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			"herdr_dagr_children: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			`config legacy pi-dispatch.json migrada a ${path} (el legacy queda como pi-dispatch.json.migrada)`,
		]);
		expect(read(path)).toEqual({ topology: "pane", keepOpen: true, tiers: { fast: { model: "zai/glm-5.3-flash" } } });
		// Renamed, not deleted: the user's file is kept under a name nothing reads
		expect(existsSync(legacyPath)).toBe(false);
		expect(read(`${legacyPath}.migrada`)).toEqual({ defaults: { topology: "pane", keepOpen: true, backend: "herdr", board: "off", tiers: { fast: { model: "zai/glm-5.3-flash" } } }, herdr_dagr: false, herdr_dagr_children: true });
		// The new file exists and the legacy is gone: read again, nothing more to say
		const second = loadConfig({ agentDir: dir });
		expect(second.defaults).toEqual(first.defaults);
		expect(second.warnings).toEqual([]);
	});

	it("legacy plano (sin envoltorio defaults) → migrado igual", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(legacyPath, JSON.stringify({ topology: "workspace", backend: "auto" }));
		const loaded = loadConfig({ agentDir: dir });
		expect(loaded.defaults).toEqual({ topology: "workspace" });
		expect(loaded.warnings).toEqual(["backend: clave fuera de la spec — descartada al migrar pi-dispatch.json", `config legacy pi-dispatch.json migrada a ${path} (el legacy queda como pi-dispatch.json.migrada)`]);
		expect(read(path)).toEqual({ topology: "workspace" });
		expect(existsSync(`${legacyPath}.migrada`)).toBe(true);
	});

	it("el rename del legacy falla → el nuevo fichero vale (migrado) y el aviso dice qué hacer; mientras el legacy siga ahí, sigue avisando", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(legacyPath, JSON.stringify({ defaults: { topology: "pane" } }));
		// A non-empty directory in the way of the rename: the write of the new file succeeds, the rename cannot
		mkdirSync(`${legacyPath}.migrada`);
		writeFileSync(join(`${legacyPath}.migrada`, "x"), "");
		const first = loadConfig({ agentDir: dir });
		expect(first.defaults).toEqual({ topology: "pane" });
		expect(read(path)).toEqual({ topology: "pane" });
		expect(first.warnings).toEqual([`config legacy pi-dispatch.json migrada a ${path}, pero NO se pudo renombrar (EISDIR: illegal operation on a directory, rename '${legacyPath}' -> '${legacyPath}.migrada') — bórrala o renómbrala a mano: seguirá avisando`]);
		const second = loadConfig({ agentDir: dir });
		expect(second.defaults).toEqual({ topology: "pane" });
		expect(second.warnings).toEqual(["config legacy pi-dispatch.json ignorada (gana herdr-tools.json) — bórrala o renómbrala para que deje de avisar"]);
	});

	it("ambos ficheros → gana el nuevo y el legacy se ignora con aviso (sin reescribir nada)", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(path, JSON.stringify({ topology: "tab" }));
		writeFileSync(legacyPath, JSON.stringify({ defaults: { topology: "pane" } }));
		expect(loadConfig({ agentDir: dir })).toEqual({ defaults: { topology: "tab" }, warnings: ["config legacy pi-dispatch.json ignorada (gana herdr-tools.json) — bórrala o renómbrala para que deje de avisar"], path });
	});

	it("legacy ilegible → aviso, nada migrado (no se crea el nuevo)", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(legacyPath, "no json");
		const loaded = loadConfig({ agentDir: dir });
		expect(loaded.defaults).toEqual({});
		expect(loaded.warnings).toHaveLength(1);
		expect(loaded.warnings[0]).toMatch(/^config ilegible \(.*pi-dispatch\.json\) — se ignora: /);
		expect(readdirSync(join(dir, "extensions-config"))).toEqual(["pi-dispatch.json"]);
		expect(path).toContain("herdr-tools.json");
	});

	it("la escritura de la migración falla → los valores del legacy se usan igualmente, aviso, y el legacy sigue ahí para la próxima", () => {
		const dir = agentDir();
		const { path, legacyPath } = configPaths(dir);
		writeFileSync(legacyPath, JSON.stringify({ defaults: { topology: "pane" } }));
		// A read-only directory: the atomic tmp file cannot be created (a non-root user, as the one running pi)
		const configDir = join(dir, "extensions-config");
		chmodSync(configDir, 0o500);
		try {
			const loaded = loadConfig({ agentDir: dir });
			expect(loaded.defaults).toEqual({ topology: "pane" });
			expect(loaded.warnings).toHaveLength(1);
			expect(loaded.warnings[0]).toMatch(/^config legacy pi-dispatch\.json leída, pero NO se pudo escribir .*herdr-tools\.json \(EACCES: permission denied, open '.*'\) — sus valores se usan igualmente$/);
			expect(existsSync(path)).toBe(false);
			expect(existsSync(legacyPath)).toBe(true);
		} finally {
			chmodSync(configDir, 0o700);
		}
	});
});

describe("saveConfig: escritura atómica", () => {
	it("crea el directorio, escribe JSON con tabuladores y salto final, sobrescribe; sin temporales dejados", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		rmSync(join(dir, "extensions-config"), { recursive: true, force: true });
		saveConfig(path, { topology: "pane", skills: ["a"], appendSystemPrompt: undefined });
		expect(readFileSync(path, "utf8")).toBe('{\n\t"topology": "pane",\n\t"skills": [\n\t\t"a"\n\t]\n}\n');
		saveConfig(path, {});
		expect(readFileSync(path, "utf8")).toBe("{}\n");
		expect(readdirSync(join(dir, "extensions-config"))).toEqual(["herdr-tools.json"]);
	});
});

describe("mergeInput: param > config > builtin, key a key", () => {
	it("sin param ni config → builtin; con config → config; con param → param (worktree incluido, #38)", () => {
		expect(mergeInput({}, {})).toEqual({ skills: false, extensions: false, topology: "tab", kind: "pi", keepOpen: false, worktree: false, contextFiles: false, appendSystemPrompt: undefined });
		expect(mergeInput({}, { topology: "pane", skills: ["a"], contextFiles: true, appendSystemPrompt: "x" })).toEqual({ skills: ["a"], extensions: false, topology: "pane", kind: "pi", keepOpen: false, worktree: false, contextFiles: true, appendSystemPrompt: "x" });
		expect(mergeInput({ topology: "workspace", skills: true }, { topology: "pane", skills: ["a"], keepOpen: true, worktree: true })).toEqual({ skills: true, extensions: false, topology: "workspace", kind: "pi", keepOpen: true, worktree: true, contextFiles: false, appendSystemPrompt: undefined });
	});
	it("`[]` y `false` explícitos cuentan como param (no caen al config)", () => {
		expect(mergeInput({ skills: [], extensions: false }, { skills: ["a"], extensions: true })).toMatchObject({ skills: [], extensions: false });
	});
	it("las keys del builtin son las de la spec §8", () => {
		expect([...CONFIG_KEYS].sort()).toEqual(["appendSystemPrompt", "contextFiles", "extensions", "keepOpen", "kind", "skills", "tiers", "topology", "worktree"]);
		expect(BUILTIN).toEqual({ skills: false, extensions: false, topology: "tab", kind: "pi", keepOpen: false, worktree: false, contextFiles: false, appendSystemPrompt: undefined });
	});
});

// ---- /herdr (pure half) ----

const names: ResourceNames = { skillNames: ["triage", "writing-specs"], extensionNames: ["pi-quotas", "hermes-memory"] };

describe("/herdr: keys", () => {
	it("parseConfigKey: top-level, tiers entero, tiers.<tier>, tiers.<tier>.model|thinking; el resto undefined", () => {
		expect(parseConfigKey("topology")).toEqual({ key: "topology", path: ["topology"] });
		expect(parseConfigKey("tiers")).toEqual({ key: "tiers", path: ["tiers"] });
		expect(parseConfigKey("tiers.fast")).toEqual({ key: "tiers.fast", path: ["tiers", "fast"] });
		expect(parseConfigKey("tiers.fast.model")).toEqual({ key: "tiers.fast.model", path: ["tiers", "fast", "model"] });
		expect(parseConfigKey("tiers.frontier.thinking")).toEqual({ key: "tiers.frontier.thinking", path: ["tiers", "frontier", "thinking"] });
		for (const bad of ["backend", "board", "tiers.turbo", "tiers.fast.rank", "tiers.fast.model.deeper", "topology.x", "Topology", ""]) expect(parseConfigKey(bad), bad).toBeUndefined();
	});
	it("allConfigKeys: las 8 keys planas + model/thinking por tier", () => {
		expect(allConfigKeys()).toEqual(["skills", "extensions", "topology", "kind", "keepOpen", "worktree", "contextFiles", "appendSystemPrompt", "tiers.frontier.model", "tiers.frontier.thinking", "tiers.standard.model", "tiers.standard.thinking", "tiers.fast.model", "tiers.fast.thinking"]);
	});
});

describe("/herdr: valores", () => {
	const parse = (key: string, raw: string) => parseConfigValue(parseConfigKey(key) ?? { key: "", path: [""] }, raw);
	it("skills/extensions: true | false | lista separada por comas o espacios", () => {
		expect(parse("skills", "true")).toEqual({ ok: true, value: true });
		expect(parse("extensions", "false")).toEqual({ ok: true, value: false });
		expect(parse("skills", "triage, writing-specs")).toEqual({ ok: true, value: ["triage", "writing-specs"] });
		expect(parse("extensions", "a b")).toEqual({ ok: true, value: ["a", "b"] });
		expect(parse("skills", "   ")).toEqual({ ok: false, why: "vacío" });
	});
	it("topology/kind/booleanos/thinking: fuera de lista → por qué con las válidas", () => {
		expect(parse("topology", "pane")).toEqual({ ok: true, value: "pane" });
		expect(parse("topology", "window")).toEqual({ ok: false, why: "debe ser uno de tab|pane|workspace" });
		expect(parse("kind", "claude")).toEqual({ ok: true, value: "claude" });
		expect(parse("kind", "")).toEqual({ ok: false, why: "vacío" });
		expect(parse("keepOpen", "yes")).toEqual({ ok: false, why: "debe ser true o false" });
		expect(parse("contextFiles", "true")).toEqual({ ok: true, value: true });
		expect(parse("worktree", "false")).toEqual({ ok: true, value: false });
		expect(parse("tiers.fast.thinking", "ultra")).toEqual({ ok: false, why: "debe ser uno de off|minimal|low|medium|high|xhigh|max" });
		expect(parse("tiers.fast.thinking", "xhigh")).toEqual({ ok: true, value: "xhigh" });
	});
	it("appendSystemPrompt y tiers.<tier>.model: texto libre no vacío, tal cual", () => {
		expect(parse("appendSystemPrompt", "sé breve y no preguntes")).toEqual({ ok: true, value: "sé breve y no preguntes" });
		expect(parse("appendSystemPrompt", "~/encargo.md")).toEqual({ ok: true, value: "~/encargo.md" });
		expect(parse("tiers.fast.model", "zai/glm-5.3-flash")).toEqual({ ok: true, value: "zai/glm-5.3-flash" });
	});
	it("`tiers` a secas o `tiers.<tier>` como destino de valor → error que dice qué fijar", () => {
		expect(parse("tiers", "fast")).toEqual({ ok: false, why: "es un objeto: fija sus campos (tiers.<tier>.model | tiers.<tier>.thinking)" });
		expect(parse("tiers.fast", "x")).toEqual({ ok: false, why: "es un objeto: fija tiers.fast.model o tiers.fast.thinking" });
	});
});

describe("/herdr: set y reset sobre el fichero crudo", () => {
	it("withConfigValue: fija una key plana; la anidada crea el objeto; las claves desconocidas del usuario siguen ahí; no muta la entrada", () => {
		const raw = { topology: "tab", backend: "herdr", tiers: { fast: { thinking: "off" } } };
		expect(withConfigValue(raw, parseConfigKey("topology")!, "pane")).toEqual({ topology: "pane", backend: "herdr", tiers: { fast: { thinking: "off" } } });
		expect(withConfigValue(raw, parseConfigKey("tiers.fast.model")!, "zai/glm-5.3-flash")).toEqual({ topology: "tab", backend: "herdr", tiers: { fast: { thinking: "off", model: "zai/glm-5.3-flash" } } });
		expect(withConfigValue(raw, parseConfigKey("tiers.standard.thinking")!, "medium")).toEqual({ topology: "tab", backend: "herdr", tiers: { fast: { thinking: "off" }, standard: { thinking: "medium" } } });
		expect(withConfigValue({}, parseConfigKey("skills")!, ["a", "b"])).toEqual({ skills: ["a", "b"] });
		expect(raw).toEqual({ topology: "tab", backend: "herdr", tiers: { fast: { thinking: "off" } } }); // untouched
	});
	it("withoutConfigKey: borra una key plana, un campo, un tier entero o todos los tiers; poda los objetos que quedan vacíos; el resto intacto", () => {
		const raw = { topology: "pane", skills: ["a"], tiers: { fast: { model: "x", thinking: "off" }, standard: { model: "y" } } };
		expect(withoutConfigKey(raw, parseConfigKey("topology")!)).toEqual({ skills: ["a"], tiers: raw.tiers });
		expect(withoutConfigKey(raw, parseConfigKey("tiers.fast.model")!)).toEqual({ topology: "pane", skills: ["a"], tiers: { fast: { thinking: "off" }, standard: { model: "y" } } });
		expect(withoutConfigKey(raw, parseConfigKey("tiers.standard")!)).toEqual({ topology: "pane", skills: ["a"], tiers: { fast: { model: "x", thinking: "off" } } });
		expect(withoutConfigKey(raw, parseConfigKey("tiers")!)).toEqual({ topology: "pane", skills: ["a"] });
		expect(withoutConfigKey({ tiers: { fast: { model: "x" } } }, parseConfigKey("tiers.fast.model")!)).toEqual({}); // empty fast → empty tiers → gone
		expect(withoutConfigKey({}, parseConfigKey("tiers.fast.model")!)).toEqual({});
	});
	it("readRawConfig: lo que hay en disco, claves desconocidas incluidas; sin fichero o ilegible → {}", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		expect(readRawConfig(path)).toEqual({});
		writeFileSync(path, JSON.stringify({ topology: "pane", backend: "auto" }));
		expect(readRawConfig(path)).toEqual({ topology: "pane", backend: "auto" });
		writeFileSync(path, "garbage");
		expect(readRawConfig(path)).toEqual({});
	});
});

describe("/herdr: texto de estado y completions", () => {
	it("sin args: cada default con su origen (config | builtin), los tiers campo a campo, avisos, el path y los comandos", () => {
		const dir = agentDir();
		const { path } = configPaths(dir);
		writeFileSync(path, JSON.stringify({ topology: "pane", tiers: { fast: { model: "zai/glm-5.3-flash" } }, backend: "auto" }));
		expect(formatConfigStatus(loadConfig({ agentDir: dir }))).toBe(
			[
				"herdr-tools — defaults de herdr_dispatch (param de la tool > config > builtin):",
				"  skills              false (builtin)",
				"  extensions          false (builtin)",
				"  topology            pane (config)",
				"  kind                pi (builtin)",
				"  keepOpen            false (builtin)",
				"  worktree            false (builtin)",
				"  contextFiles        false (builtin)",
				"  appendSystemPrompt  (ausente) (builtin)",
				"  tiers.frontier      model (ausente) (builtin) · thinking high (builtin)",
				"  tiers.standard      model (ausente) (builtin) · thinking (ausente) (builtin)",
				"  tiers.fast          model zai/glm-5.3-flash (config) · thinking low (builtin)",
				"",
				`  fichero             ${path}`,
				"",
				"⚠ config: backend: clave desconocida — se ignora",
				"",
				"Comandos:",
				"  /herdr config <key> <valor>    e.g. /herdr config topology pane · /herdr config skills a,b · /herdr config tiers.fast.model provider/id",
				"  /herdr config reset [key]      vuelve a builtin (todo, si no hay key)",
			].join("\n"),
		);
	});

	it("completions: subcomando; keys + reset; valores de la key (topology, kind, booleans, thinking, nombres de skills/extensions); reset → keys", () => {
		const values = (prefix: string) => configCompletions(prefix, names)?.map((c) => c.value);
		expect(configCompletions("", names)).toEqual([{ value: "config ", label: "config" }]);
		expect(configCompletions("con", names)).toEqual([{ value: "config ", label: "config" }]);
		expect(configCompletions("config ", names)).toEqual(expect.arrayContaining([{ value: "reset ", label: "reset" }, { value: "topology ", label: "topology" }, { value: "tiers.fast.model ", label: "tiers.fast.model" }]));
		expect(values("config t")).toEqual(["topology ", "tiers.frontier.model ", "tiers.frontier.thinking ", "tiers.standard.model ", "tiers.standard.thinking ", "tiers.fast.model ", "tiers.fast.thinking "]);
		expect(values("config topology ")).toEqual(["tab", "pane", "workspace"]);
		expect(values("config topology p")).toEqual(["pane"]);
		expect(values("config kind ")).toEqual(["pi", "claude", "codex", "gemini", "cursor"]);
		expect(values("config keepOpen ")).toEqual(["true", "false"]);
		expect(values("config skills ")).toEqual(["true", "false", "triage", "writing-specs"]);
		expect(values("config extensions ")).toEqual(["true", "false", "pi-quotas", "hermes-memory"]);
		expect(values("config tiers.fast.thinking ")).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(configCompletions("config tiers.fast.model ", names)).toBeNull(); // free text
		expect(configCompletions("config appendSystemPrompt cualquier cosa", names)).toBeNull();
		expect(values("config reset ")).toEqual(allConfigKeys());
		expect(configCompletions("config reset topology ", names)).toBeNull();
		expect(configCompletions("nada ", names)).toBeNull();
	});
});
