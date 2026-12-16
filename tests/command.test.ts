import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeDispatchCommand, type CommandCtxLike } from "../src/command.ts";
import { loadDefaults, saveDefaults, type DispatchDefaults } from "../src/config.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(saved: DispatchDefaults = {}, options?: { skillNames?: string[]; extNames?: string[] }) {
	const base = mkdtempSync(join(tmpdir(), "pi-herdr-cmd-"));
	tmpDirs.push(base);
	const configPath = join(base, "pi-herdr.json");
	saveDefaults(configPath, saved);
	const boardChanges: ("on" | "off")[] = [];
	const deps = {
		configPath,
		load: () => loadDefaults(configPath),
		save: (d: DispatchDefaults) => saveDefaults(configPath, d),
		skillNames: () => options?.skillNames ?? ["writing-specs", "triage"],
		extNames: () => options?.extNames ?? ["pi-monitor"],
		kinds: ["pi", "claude", "codex"],
		onBoardChange: (v: "on" | "off") => boardChanges.push(v),
	};
	const cmd = makeDispatchCommand(deps);
	const notifies: { msg: string; level: string }[] = [];
	const selects: string[] = [];
	let queue: string[] = [];
	const ctx: CommandCtxLike = {
		hasUI: true,
		ui: {
			notify: (msg, level) => notifies.push({ msg, level }),
			select: async (_t, items) => {
				selects.push(items[0] ?? "");
				const next = queue.shift();
				return next !== undefined && items.includes(next) ? next : undefined;
			},
		},
	};
	return { cmd, ctx, notifies, configPath, setQueue: (q: string[]) => (queue = q), selects, boardChanges };
}

const read = (p: string): DispatchDefaults =>
	(JSON.parse(readFileSync(p, "utf8")) as { defaults: DispatchDefaults }).defaults;

/** Fichero crudo con claves que loadDefaults filtra al cargar (inválidas/futuras). */
function injectRaw(p: string, defaults: Record<string, unknown>): void {
	writeFileSync(p, JSON.stringify({ defaults }, null, "\t") + "\n");
}
const readRaw = (p: string): Record<string, unknown> =>
	(JSON.parse(readFileSync(p, "utf8")) as { defaults: Record<string, unknown> }).defaults;

describe("/dispatch bare", () => {
	it("muestra los 6 defaults con origen y la ayuda", async () => {
		const { cmd, ctx, notifies } = setup({ skills: true });
		await cmd.handler("", ctx);
		const msg = notifies[0]!.msg;
		for (const k of ["skills", "extensions", "topology", "kind", "keepOpen", "worktree"]) {
			expect(msg).toContain(k);
		}
		expect(msg).toMatch(/skills.*config/); // origen
		expect(msg).toMatch(/extensions.*builtin|extensions.*default/);
		expect(msg).toContain("/dispatch config");
	});

	it("config inválida en las keys nuevas → warning visible en el status (spec 008 R8/GWT8)", async () => {
		const { cmd, ctx, notifies, configPath } = setup();
		injectRaw(configPath, { contextFiles: "si", appendSystemPrompt: "" });
		await cmd.handler("", ctx);
		const msg = notifies[0]!.msg;
		expect(msg).toContain("⚠ config");
		expect(msg).toContain("contextFiles");
		expect(msg).toContain("appendSystemPrompt");
	});
});

describe("/dispatch config <key> <valor>", () => {
	it("bool y lista y enum", async () => {
		const { cmd, ctx, configPath } = setup();
		await cmd.handler("config skills true", ctx);
		expect(read(configPath)).toEqual({ skills: true });
		await cmd.handler("config skills writing-specs,triage", ctx);
		expect(read(configPath)).toEqual({ skills: ["writing-specs", "triage"] });
		await cmd.handler("config topology pane", ctx);
		expect(read(configPath)).toEqual({ skills: ["writing-specs", "triage"], topology: "pane" });
		await cmd.handler("config kind claude", ctx);
		expect(read(configPath).kind).toBe("claude");
		await cmd.handler("config worktree true", ctx);
		expect(read(configPath).worktree).toBe(true);
	});
	it("valor inválido → error y no cambia", async () => {
		const { cmd, ctx, configPath, notifies } = setup({ keepOpen: true });
		await cmd.handler("config topology x", ctx);
		expect(read(configPath)).toEqual({ keepOpen: true });
		expect(notifies.some((n) => n.level === "error")).toBe(true);
	});
	it("key inválida → error", async () => {
		const { cmd, ctx, notifies } = setup();
		await cmd.handler("config nope true", ctx);
		expect(notifies.some((n) => n.level === "error" && /nope/i.test(n.msg))).toBe(true);
	});
});

describe("/dispatch config — preservación de claves crudas (M2)", () => {
	it("guardar un default NO elimina otras claves del fichero (p.ej. inválidas)", async () => {
		const { cmd, ctx, configPath } = setup();
		injectRaw(configPath, { topology: "Matrix", kind: "claude" });
		await cmd.handler("config keepOpen true", ctx);
		const raw = readRaw(configPath);
		expect(raw.topology).toBe("Matrix"); // la inválida SIGUE
		expect(raw.kind).toBe("claude");
		expect(raw.keepOpen).toBe(true);
	});
	it("reset de un key NO elimina otras claves del fichero", async () => {
		const { cmd, ctx, configPath } = setup();
		injectRaw(configPath, { topology: "Matrix", kind: "claude" });
		await cmd.handler("reset kind", ctx);
		const raw = readRaw(configPath);
		expect(raw.topology).toBe("Matrix");
		expect("kind" in raw).toBe(false);
	});
});

describe("/dispatch config — aviso de combinación no despachable (M3)", () => {
	it("set skills con kind≠pi configurado → warning", async () => {
		const { cmd, ctx, notifies, configPath } = setup({ kind: "claude" });
		await cmd.handler("config skills true", ctx);
		expect(read(configPath)).toEqual({ kind: "claude", skills: true });
		const warn = notifies.find((n) => n.level === "warning");
		expect(warn?.msg).toMatch(/skills\/extensions.*kind|kind.*skills\/extensions/s);
	});
	it("set kind≠pi con skills configuradas → warning (viceversa)", async () => {
		const { cmd, ctx, notifies } = setup({ skills: ["writing-specs"] });
		await cmd.handler("config kind claude", ctx);
		const warn = notifies.find((n) => n.level === "warning");
		expect(warn?.msg).toMatch(/skills\/extensions.*kind|kind.*skills\/extensions/s);
	});
	it("kind pi (o sin skills) → sin warning", async () => {
		const { cmd, ctx, notifies } = setup({ skills: true });
		await cmd.handler("config kind pi", ctx);
		await cmd.handler("config keepOpen true", ctx);
		expect(notifies.some((n) => n.level === "warning")).toBe(false);
	});
});

describe("/dispatch reset", () => {
	it("reset total y por key", async () => {
		const { cmd, ctx, configPath } = setup({ skills: true, topology: "pane" });
		await cmd.handler("reset skills", ctx);
		expect(read(configPath)).toEqual({ topology: "pane" });
		await cmd.handler("reset", ctx);
		expect(read(configPath)).toEqual({});
	});
});

describe("wizard", () => {
	it("secuencia skills→true→Done persiste", async () => {
		const { cmd, ctx, configPath, setQueue } = setup();
		setQueue(["skills", "true", "Done"]);
		await cmd.handler("config", ctx);
		expect(read(configPath)).toEqual({ skills: true });
	});
	it("headless: usage sin select", async () => {
		const { cmd, ctx, notifies, selects } = setup();
		ctx.hasUI = false;
		await cmd.handler("config", ctx);
		expect(selects).toHaveLength(0);
		expect(notifies[0]!.msg).toMatch(/usage|config/i);
	});
});

describe("completions", () => {
	it("posición 0: config|reset", () => {
		const { cmd } = setup();
		const vals = (p: string) => (cmd.completions(p) ?? []).map((i) => i.value);
		expect(vals("")).toEqual(["config ", "reset "]);
		expect(vals("conf")).toEqual(["config "]);
	});
	it("posición 1: keys para config y reset", () => {
		const { cmd } = setup();
		const vals = (p: string) => (cmd.completions(p) ?? []).map((i) => i.value);
		expect(vals("config ")).toEqual(["skills ", "extensions ", "topology ", "kind ", "keepOpen ", "worktree ", "board ", "contextFiles ", "appendSystemPrompt ", "backend "]);
		expect(vals("config sk")).toEqual(["skills "]);
		expect(vals("reset sk")).toEqual(["skills "]);
	});
	it("posición 2: valores por key (bool/enum/kinds/nombres)", () => {
		const { cmd } = setup();
		const vals = (p: string) => (cmd.completions(p) ?? []).map((i) => i.value);
		expect(vals("config keepOpen ")).toEqual(["true", "false"]);
		expect(vals("config topology ")).toEqual(["tab", "pane", "workspace"]);
		expect(vals("config kind ")).toEqual(["pi", "claude", "codex"]);
		expect(vals("config skills ")).toEqual(["true", "false", "writing-specs", "triage"]);
		expect(vals("config extensions ")).toEqual(["true", "false", "pi-monitor"]);
	});
});

describe("/dispatch config backend (spec 009 D2)", () => {
	it("bare: muestra backend con origen — builtin auto", async () => {
		const { cmd, ctx, notifies } = setup();
		await cmd.handler("", ctx);
		expect(notifies[0]!.msg).toMatch(/backend\s+auto \(builtin\)/);
	});

	it("config backend herdr → persiste", async () => {
		const { cmd, ctx, configPath } = setup();
		await cmd.handler("config backend herdr", ctx);
		expect(read(configPath)).toEqual({ backend: "herdr" });
	});

	it("valor inválido → error y no cambia", async () => {
		const { cmd, ctx, configPath, notifies } = setup({ keepOpen: true });
		await cmd.handler("config backend x", ctx);
		expect(read(configPath)).toEqual({ keepOpen: true });
		expect(notifies.some((n) => n.level === "error")).toBe(true);
	});

	it("wizard lista backend con opciones auto | herdr | local", async () => {
		const { cmd, ctx, configPath, setQueue } = setup();
		setQueue(["backend", "local", "Done"]);
		await cmd.handler("config", ctx);
		expect(read(configPath)).toEqual({ backend: "local" });
	});

	it("completions: backend → auto|herdr|local; aparece en las keys", () => {
		const { cmd } = setup();
		const vals = (p: string) => (cmd.completions(p) ?? []).map((i) => i.value);
		expect(vals("config backend ")).toEqual(["auto", "herdr", "local"]);
		expect(vals("config ")).toContain("backend ");
	});
});

describe("/dispatch bare — flags dagr readonly (spec 005 D5)", () => {
	it("muestra herdr_dagr/herdr_dagr_children con origen", async () => {
		const s = setup();
		await s.cmd.handler("", s.ctx);
		const msg = s.notifies[0]!.msg;
		expect(msg).toMatch(/herdr_dagr\s+true \(builtin\)/);
		expect(msg).toMatch(/herdr_dagr_children\s+true \(builtin\)/);
	});
});

describe("/dispatch bare — tiers readonly (niveles de agente)", () => {
	it("muestra cada tier con model/thinking y origen builtin/config; ausente se pinta", async () => {
		const s = setup({ tiers: { fast: { model: "zai/glm-5.3-flash" } } });
		await s.cmd.handler("", s.ctx);
		const msg = s.notifies[0]!.msg;
		expect(msg).toMatch(/tiers\.frontier\s+model \(ausente\) · thinking high \(builtin\)/);
		expect(msg).toMatch(/tiers\.standard\s+model \(ausente\) · thinking \(ausente\)/);
		expect(msg).toMatch(/tiers\.fast\s+model zai\/glm-5\.3-flash \(config\) · thinking low \(builtin\)/);
	});
	it("sin config de tiers → el bloque igual (builtin visible: frontier/fast sin modelo)", async () => {
		const s = setup();
		await s.cmd.handler("", s.ctx);
		expect(s.notifies[0]!.msg).toMatch(/tiers\.frontier\s+model \(ausente\) · thinking high \(builtin\)/);
	});
});

describe("/dispatch config board (spec 007 D6)", () => {
	it("config board off → persiste y llama onBoardChange(off)", async () => {
		const { cmd, ctx, configPath, boardChanges } = setup();
		await cmd.handler("config board off", ctx);
		expect(read(configPath)).toEqual({ board: "off" });
		expect(boardChanges).toEqual(["off"]);
	});

	it("reset board → onBoardChange(on); reset total también (vuelta a builtin)", async () => {
		const { cmd, ctx, boardChanges } = setup({ board: "off" });
		await cmd.handler("reset board", ctx);
		expect(boardChanges).toEqual(["on"]);
		await cmd.handler("reset", ctx);
		expect(boardChanges).toEqual(["on", "on"]);
	});

	it("valor inválido → error y sin cambio ni callback", async () => {
		const { cmd, ctx, configPath, notifies, boardChanges } = setup();
		await cmd.handler("config board si", ctx);
		expect(read(configPath)).toEqual({});
		expect(boardChanges).toEqual([]);
		expect(notifies.some((n) => n.level === "error")).toBe(true);
	});

	it("wizard lista board con opciones on | off", async () => {
		const { cmd, ctx, configPath, setQueue } = setup();
		// el select fake solo devuelve valores PRESENTES en los items: si "board"
		// no está en las keys o "off" no en sus opciones, no persiste nada
		setQueue(["board", "off", "Done"]);
		await cmd.handler("config", ctx);
		expect(read(configPath)).toEqual({ board: "off" });
	});
});

describe("/dispatch — contextFiles y appendSystemPrompt (spec 008 D5)", () => {
	it("bare: muestra las dos keys con origen; ausente se pinta '(ausente)'", async () => {
		const { cmd, ctx, notifies } = setup({ contextFiles: true });
		await cmd.handler("", ctx);
		const msg = notifies[0]!.msg;
		expect(msg).toContain("contextFiles");
		expect(msg).toMatch(/contextFiles\s+true \(config\)/);
		expect(msg).toMatch(/appendSystemPrompt\s+\(ausente\) \(builtin\)/);
	});

	it("config contextFiles true → persiste", async () => {
		const { cmd, ctx, configPath } = setup();
		await cmd.handler("config contextFiles true", ctx);
		expect(read(configPath)).toEqual({ contextFiles: true });
	});

	it("config appendSystemPrompt 'texto largo' → persiste entero (join de parts)", async () => {
		const { cmd, ctx, configPath } = setup();
		await cmd.handler("config appendSystemPrompt Eres un revisor meticuloso", ctx);
		expect(read(configPath)).toEqual({ appendSystemPrompt: "Eres un revisor meticuloso" });
	});

	it("config appendSystemPrompt sin valor → error, hint de texto libre y sin cambio", async () => {
		const { cmd, ctx, configPath, notifies } = setup({ keepOpen: true });
		await cmd.handler("config appendSystemPrompt", ctx);
		expect(read(configPath)).toEqual({ keepOpen: true });
		const err = notifies.find((n) => n.level === "error");
		expect(err?.msg).toMatch(/texto o path/);
	});

	it("reset appendSystemPrompt → key borrada del fichero crudo (ausente), otras intactas", async () => {
		const { cmd, ctx, configPath } = setup();
		injectRaw(configPath, { appendSystemPrompt: "x", kind: "claude" });
		await cmd.handler("reset appendSystemPrompt", ctx);
		const raw = readRaw(configPath);
		expect("appendSystemPrompt" in raw).toBe(false);
		expect(raw.kind).toBe("claude");
	});

	it("wizard appendSystemPrompt: usa ui.input cuando existe", async () => {
		const { cmd, ctx, configPath, setQueue } = setup();
		const titles: string[] = [];
		ctx.ui.input = async (title) => {
			titles.push(title);
			return "Eres un revisor meticuloso";
		};
		setQueue(["appendSystemPrompt", "Done"]);
		await cmd.handler("config", ctx);
		expect(read(configPath)).toEqual({ appendSystemPrompt: "Eres un revisor meticuloso" });
		expect(titles).toHaveLength(1);
		expect(titles[0]).toMatch(/appendSystemPrompt/);
	});

	it("wizard sin ui.input → notify usage sin crash, nada persistido", async () => {
		const { cmd, ctx, configPath, notifies, setQueue } = setup();
		setQueue(["appendSystemPrompt", "Done"]);
		await cmd.handler("config", ctx);
		expect(read(configPath)).toEqual({});
		expect(notifies.some((n) => /config appendSystemPrompt/.test(n.msg))).toBe(true);
	});

	it("completions: contextFiles → true|false; appendSystemPrompt → sin opciones", () => {
		const { cmd } = setup();
		const vals = (p: string) => (cmd.completions(p) ?? []).map((i) => i.value);
		expect(vals("config contextFiles ")).toEqual(["true", "false"]);
		expect(vals("config appendSystemPrompt ")).toEqual([]);
	});

	it("M3: set contextFiles con kind≠pi en config → warning de combinación no despachable", async () => {
		const { cmd, ctx, notifies, configPath } = setup({ kind: "claude" });
		await cmd.handler("config contextFiles true", ctx);
		expect(read(configPath)).toEqual({ kind: "claude", contextFiles: true });
		const warn = notifies.find((n) => n.level === "warning");
		expect(warn?.msg).toMatch(/contextFiles/);
	});
});
