import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { dispatch, dispatchReport, listDispatches, promptAgent, readAgent, waitArgs, type DispatchDeps, type DispatchResult } from "../src/dispatch.ts";
import { resolveBackend } from "../src/herdr.ts";
import { defaultResourceDirs } from "../src/resources.ts";
import { saveDefaults, loadDefaults } from "../src/config.ts";
import { Registry } from "../src/registry.ts";
import type { WatchEvent } from "../src/watch.ts";
import type { ChildProcess } from "node:child_process";
import { agentGetJson, dagrFake, deferred, fakeRun, fx, ok } from "./helpers.ts";
import { serializeSetup } from "../src/setup.ts";

type SettleHandler = (name: string, ev: WatchEvent) => Promise<boolean>;

function makeDeps(overrides?: Partial<DispatchDeps> & {
	settleDecisions?: boolean[];
	config?: import("../src/config.ts").DispatchDefaults;
	configPath?: string;
}): {
	deps: DispatchDeps;
	settleEvents: { name: string; ev: WatchEvent }[];
	armedWith: string[];
} {
	const settleEvents: { name: string; ev: WatchEvent }[] = [];
	const armedWith: string[] = [];
	const decisions = overrides?.settleDecisions ?? [false];
	let i = 0;
	const settleFor = (): SettleHandler => {
		return async (name, ev) => {
			settleEvents.push({ name, ev });
			return decisions[Math.min(i++, decisions.length - 1)] ?? false;
		};
	};
	const deps: DispatchDeps = {
		run: overrides?.run ?? fakeRun({}).run,
		registry: overrides?.registry ?? new Registry(),
		cwd: overrides?.cwd ?? "/repo",
		spawnWait: overrides?.spawnWait ?? (() => ({ kill() {} }) as unknown as ChildProcess),
		arm:
			overrides?.arm ??
			((_wd, name, _onEvent) => {
				armedWith.push(name);
				return { stop() {} };
			}),
		settleFor: overrides?.settleFor ?? settleFor,
		resourceDirs: overrides?.resourceDirs ?? defaultResourceDirs({ HOME: "/no-home" }),
		getConfig: overrides?.configPath
			? () => loadDefaults(overrides.configPath!).defaults
			: () => ({ ...(overrides?.config ?? {}) }),
	};
	return { deps, settleEvents, armedWith };
}

const routes = {
	"agent list": ok('{"id":"cli:agent:list","result":{"agents":[]},"type":"agent_list"}'),
	"tab create": ok(fx("tab-create")),
	"agent start": ok('{"result":{"type":"ok"}}'),
	"agent prompt": ok('{"result":{"type":"ok"}}'),
	"tab close": ok('{"result":{"type":"ok"}}'),
};

const baseRecord: import("../src/registry.ts").DispatchRecord = {
	agent: "impl-x",
	taskId: "hd-1",
	topology: "tab",
	targetId: "w4:t4K",
	paneId: "w4:p4M",
	cwd: "/repo",
	keepOpen: false,
	createdAt: Date.now(),
	status: "live",
};

	describe("dispatch_prompt", () => {
	it("agente desconocido: error que remite a dispatch_agents", async () => {
		const { run } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await expect(promptAgent(deps, "fantasma", "sigue")).rejects.toThrow(/no encontrado.*dispatch_agents/s);
	});

	it("record cerrado: error que sugiere nuevo dispatch", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord, agent: "viejo", status: "closed" });
		await expect(promptAgent(deps, "viejo", "sigue")).rejects.toThrow(/dispatch/);
	});

	it("agent_blocked: devuelve aviso de aprobación sin lanzar", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" } });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		const msg = await promptAgent(deps, "impl-x", "sigue");
		expect(msg).toMatch(/aprobaci/i);
	});

	it("submitted: OK sin re-armar watcher (arm no llamado)", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps, armedWith } = makeDeps({ run, registry });
		registry.add(baseRecord);
		const msg = await promptAgent(deps, "impl-x", "segunda ronda");
		expect(msg).toMatch(/impl-x/);
		expect(armedWith).toHaveLength(0);
	});

	it("record live restaurado SIN watcher: el mensaje NO promete notificación de settle (issue #17)", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		deps.watchers = new Map(); // reconcile fallido (I4, rev #13): live sin watcher
		const msg = await promptAgent(deps, "impl-x", "sigue");
		expect(msg).toMatch(/Prompt enviado a impl-x/);
		expect(msg).not.toMatch(/watcher activo notificar/);
		expect(msg).toMatch(/SIN watcher/i);
	});

	it("con watcher en el map: mantiene la guía de no re-armar (issue #17)", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		deps.watchers = new Map([["impl-x", { stop() {} }]]);
		const msg = await promptAgent(deps, "impl-x", "sigue");
		expect(msg).toMatch(/watcher activo notificar/);
	});
});

describe("dispatch_prompt — interrupt (spec 006)", () => {
	/** Route `agent get` con el estado que queramos ver. */
	const getRoute = (status: string) => ok(agentGetJson(status));
	const sendKeysOk = ok('{"result":{"type":"ok"}}');

	it("agente working: calls en orden prompt→get→send-keys con key esc, grace seteado, respuesta menciona la interrupción (GWT1/R1)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "para el test y reporta", true);
		expect(calls.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["agent prompt", "agent get", "agent send-keys"]);
		expect(calls[2]!.args).toEqual(["agent", "send-keys", "impl-x", "esc"]);
		expect(registry.get("impl-x")!.interruptGrace).toBe(true);
		expect(msg).toMatch(/esc enviado/);
		expect(msg).toMatch(/interrupted/); // aviso del grace: settle sin recovery NO cierra
	});

	it("agente idle: cero send-keys, SIN grace, respuesta 'no estaba trabajando' (GWT2/R2)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("idle"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "sigue", true);
		expect(calls.filter((c) => c.args[1] === "send-keys")).toHaveLength(0);
		expect(registry.get("impl-x")!.interruptGrace).toBeUndefined();
		expect(msg).toMatch(/no estaba trabajando \(idle\)/);
		expect(msg).not.toMatch(/esc enviado/);
	});

	it("prompt rechazado con agent_blocked: mensaje blocked actual, cero send-keys y cero get (GWT3/R3)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" },
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "sigue", true);
		expect(msg).toMatch(/aprobaci/i);
		expect(calls.filter((c) => c.args[1] !== "prompt")).toHaveLength(0);
		expect(registry.get("impl-x")!.interruptGrace).toBeUndefined();
	});

	it("send-keys exit 1: SIN throw; prompt encolado + fallo con hint de reintento; SIN grace (GWT4/R4)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": { code: 1, stdout: "", stderr: "boom-keys" },
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "sigue", true);
		expect(msg).toMatch(/encolado/);
		expect(msg).toMatch(/falló.*boom-keys/s);
		expect(msg).toMatch(/reintenta/i);
		expect(registry.get("impl-x")!.interruptGrace).toBeUndefined();
		expect(calls.filter((c) => c.args[1] === "send-keys")).toHaveLength(1);
	});

	it("agent get falla: SIN esc (solo un working verificado se interrumpe), respuesta honesta con el error", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": { code: 1, stdout: "", stderr: "boom-get" },
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "sigue", true);
		expect(msg).toMatch(/Prompt enviado/);
		expect(msg).toMatch(/no se pudo verificar/i);
		expect(calls.filter((c) => c.args[1] === "send-keys")).toHaveLength(0);
		expect(registry.get("impl-x")!.interruptGrace).toBeUndefined();
	});

	it("despacho live SIN watcher: esc enviado + nota sin-watcher de #17 en la respuesta (GWT11/R10)", async () => {
		const { run } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		deps.watchers = new Map(); // live sin watcher (I4, rev #13)
		const msg = await promptAgent(deps, "impl-x", "sigue", true);
		expect(msg).toMatch(/esc enviado/);
		expect(msg).toMatch(/SIN watcher/i);
	});

	it("agente desconocido o cerrado con interrupt: errores actuales intactos, CERO calls (GWT12/R10)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		await expect(promptAgent(deps, "fantasma", "x", true)).rejects.toThrow(/no encontrado.*dispatch_agents/s);
		registry.add({ ...baseRecord, agent: "viejo", status: "closed" });
		await expect(promptAgent(deps, "viejo", "x", true)).rejects.toThrow(/dispatch/);
		expect(calls).toHaveLength(0);
	});

	it("doble interrupt con grace ya activo: re-set idempotente (caso límite)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		await promptAgent(deps, "impl-x", "ronda 1", true);
		await promptAgent(deps, "impl-x", "ronda 2", true);
		expect(calls.filter((c) => c.args[1] === "send-keys")).toHaveLength(2);
		expect(registry.get("impl-x")!.interruptGrace).toBe(true);
	});

	it("sin interrupt: respuesta y calls byte-idénticos a hoy — ni get ni send-keys (objetivo 5)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent get": getRoute("working"),
			"agent send-keys": sendKeysOk,
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const msg = await promptAgent(deps, "impl-x", "sigue");
		expect(msg).toBe("Prompt enviado a impl-x. El watcher activo notificará el próximo settle; no re-armes nada.");
		expect(calls.map((c) => c.args[1])).toEqual(["prompt"]);
	});
});

describe("dispatch_read", () => {
	it("passthrough de agentRead con lines default 200", async () => {
		const { run, calls } = fakeRun({ ...routes, "agent read": ok("texto del agente") });
		const { deps } = makeDeps({ run });
		const out = await readAgent(deps, "impl-x");
		expect(out).toBe("texto del agente");
		expect(calls[0].args).toEqual(["agent", "read", "impl-x", "--source", "recent-unwrapped", "--lines", "200"]);
	});
});

describe("dispatch_agents", () => {
	it("lista los despachos del registry en líneas legibles", () => {
		const registry = new Registry();
		registry.add({ ...baseRecord, agent: "uno", status: "live" });
		registry.add({
			...baseRecord,
			agent: "dos",
			topology: "workspace",
			targetId: "w5",
			status: "closed",
			worktree: { repo: "/r", dir: "/d", branch: "hd/dos" },
			piArgs: ["--no-skills", "--skill", "/a"],
		});
		const out = listDispatches({ ...makeDeps({ registry }).deps, registry });
		const lines = out.split("\n");
		expect(lines.some((l) => l.includes("uno") && l.includes("live") && l.includes("tab"))).toBe(true);
		expect(lines.some((l) => l.includes("dos") && l.includes("--no-skills") && l.includes("--skill"))).toBe(true);
		expect(lines.some((l) => l.includes("dos") && l.includes("closed") && l.includes("workspace") && l.includes("hd/dos"))).toBe(true);
	});

	it("pinta los flags de context files/prompt en la línea del agente (spec 008 R9/D6)", () => {
		const registry = new Registry();
		registry.add({
			...baseRecord,
			agent: "tres",
			piArgs: ["--no-skills", "--no-extensions", "-e", "/x/state.ts", "--no-context-files", "--append-system-prompt", "Eres un revisor meticuloso"],
		});
		const out = listDispatches({ ...makeDeps({ registry }).deps, registry });
		const line = out.split("\n").find((l) => l.includes("tres"))!;
		expect(line).toContain("--no-context-files");
		expect(line).toContain("--append-system-prompt");
		expect(line).toContain("Eres un revisor meticuloso");
	});
});

/** ResourceDirs con un skill "a", una extensión local y la de estado (spec 002). */
function resDirsFixture() {
	const base = mkdtempSync(join(tmpdir(), "pi-herdr-dsp-"));
	const d = {
		piSkills: join(base, "skills"),
		agentsSkills: join(base, "agents"),
		extensions: join(base, "ext"),
		settingsJson: join(base, "settings.json"),
		stateExt: join(base, "ext", "herdr-agent-state.ts"),
		npmNodeModules: join(base, "npm"),
		gitRoot: join(base, "git"),
	};
	mkdirSync(join(d.piSkills, "a"), { recursive: true });
	writeFileSync(join(d.piSkills, "a", "SKILL.md"), "a");
	mkdirSync(d.extensions, { recursive: true });
	writeFileSync(d.settingsJson, "{}");
	writeFileSync(d.stateExt, "// state");
	return d;
}

describe("dispatch — skills/extensions", () => {

	it("default: piArgs al agentStart tras -- (--no-skills --no-extensions -e state --no-context-files) y en el record", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry, resourceDirs: resDirsFixture() });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		const dash = startCall.args.indexOf("--");
		expect(startCall.args.slice(dash + 1)).toEqual(["--no-skills", "--no-extensions", "-e", deps.resourceDirs.stateExt, "--no-context-files"]);
		expect(registry.get(r.agent)!.piArgs).toEqual(["--no-skills", "--no-extensions", "-e", deps.resourceDirs.stateExt, "--no-context-files"]);
	});

	it("config skills:true → child SIN --no-skills", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { skills: true } });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).not.toContain("--no-skills");
		expect(startCall.args).toContain("--no-extensions");
	});

	it("param skills lista → --skill resuelto; param gana a config", async () => {
		const { run, calls } = fakeRun(routes);
		const rd = resDirsFixture();
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry, resourceDirs: rd, config: { skills: true } });
		await dispatch(deps, { task: "revisa el login", skills: ["a"] }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).toContain("--no-skills");
		expect(startCall.args).toContain(join(rd.piSkills, "a", "SKILL.md"));
	});

	it("skill irresoluble → error ANTES de crear tab", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { task: "x", skills: ["zzz"] }, { HERDR_ENV: "1" })).rejects.toThrow(/zzz/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});

	it("kind!=pi con skills param → error temprano (D4)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { task: "x", kind: "claude", skills: true }, { HERDR_ENV: "1" })).rejects.toThrow(/pi/i);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});
	it("kind!=pi SIN params de recursos → CERO flags pi (regresión D4)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await dispatch(deps, { task: "revisa", kind: "claude" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).not.toContain("--");
		expect(startCall.args).not.toContain("--no-skills");
		expect(startCall.args).not.toContain("-e");
	});

	it("config se recarga en cada dispatch: /dispatch config aplica en la MISMA sesión (R6)", async () => {
		const { run, calls } = fakeRun(routes);
		const rd = resDirsFixture();
		const cfgPath = join(dirname(rd.settingsJson), "pi-herdr.json");
		const { deps } = makeDeps({ run, resourceDirs: rd, configPath: cfgPath });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		let c1 = calls.find((c) => c.args[1] === "start")!.args;
		expect(c1).toContain("--no-skills");
		saveDefaults(cfgPath, { skills: true }); // /dispatch config skills true
		await dispatch(deps, { task: "revisa el login otra" }, { HERDR_ENV: "1" });
		const c2 = calls.filter((c) => c.args[1] === "start")[1]!.args;
		expect(c2).not.toContain("--no-skills");
	});

	it("contextFiles:true param → SIN --no-context-files", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await dispatch(deps, { task: "revisa el login", contextFiles: true }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).not.toContain("--no-context-files");
		expect(startCall.args).toContain("--no-skills"); // el resto de flags intacto
	});

	it("config contextFiles:true + param false explícito → param gana (flag presente)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { contextFiles: true } });
		await dispatch(deps, { task: "revisa el login", contextFiles: false }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).toContain("--no-context-files");
	});

	it("kind!=pi con contextFiles config explícita (aunque valga builtin) → error temprano", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { contextFiles: false } });
		await expect(dispatch(deps, { task: "x", kind: "claude" }, { HERDR_ENV: "1" })).rejects.toThrow(/contextFiles/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});

	it("param appendSystemPrompt texto con espacios → valor entero en el passthrough y el record", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry, resourceDirs: resDirsFixture() });
		const r = await dispatch(deps, { task: "revisa el login", appendSystemPrompt: "Eres un revisor meticuloso" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		const dash = startCall.args.indexOf("--");
		expect(startCall.args.slice(dash + 1)).toEqual(
			["--no-skills", "--no-extensions", "-e", deps.resourceDirs.stateExt, "--no-context-files", "--append-system-prompt", "Eres un revisor meticuloso"]);
		expect(registry.get(r.agent)!.piArgs).toContain("Eres un revisor meticuloso");
	});

	it("param appendSystemPrompt whitespace-only → error ANTES de crear tab", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { task: "x", appendSystemPrompt: "   " }, { HERDR_ENV: "1" })).rejects.toThrow(/appendSystemPrompt/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});

	it("config appendSystemPrompt → flag presente sin param, path intacto (R6-style)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { appendSystemPrompt: "/p/prompt.md" } });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).toContain("--append-system-prompt");
		expect(startCall.args).toContain("/p/prompt.md"); // passthrough literal: sin resolver el path
	});

	it("kind!=pi con appendSystemPrompt param → error temprano", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { task: "x", kind: "claude", appendSystemPrompt: "y" }, { HERDR_ENV: "1" })).rejects.toThrow(/appendSystemPrompt/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});
});

/** Flags tras el `--` del agent start (lo que recibe pi). */
function piArgsOf(calls: { args: string[] }[]): string[] {
	const startCall = calls.find((c) => c.args[1] === "start")!;
	return startCall.args.slice(startCall.args.indexOf("--") + 1);
}

describe("dispatch — tier / model / thinking", () => {
	const base = (deps: DispatchDeps) => ["--no-skills", "--no-extensions", "-e", deps.resourceDirs.stateExt, "--no-context-files"];

	it("tier fast → --thinking low (builtin, sin modelo) tras los flags existentes; viaja en el record", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry, resourceDirs: resDirsFixture() });
		const r = await dispatch(deps, { task: "parsea las fichas", tier: "fast" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls)).toEqual([...base(deps), "--thinking", "low"]);
		expect(registry.get(r.agent)!.piArgs).toEqual([...base(deps), "--thinking", "low"]);
	});
	it("tier frontier → --thinking high; tier standard → sin --model ni --thinking (≈ hoy)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await dispatch(deps, { task: "diseña la arquitectura", tier: "frontier" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls)).toEqual([...base(deps), "--thinking", "high"]);
		const { run: run2, calls: calls2 } = fakeRun(routes);
		const { deps: deps2 } = makeDeps({ run: run2, resourceDirs: resDirsFixture() });
		await dispatch(deps2, { task: "revisa el login", tier: "standard" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls2)).toEqual(base(deps2));
	});
	it("config tiers.fast.model → --model del config + --thinking del builtin conservado", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { tiers: { fast: { model: "zai/glm-5.3-flash" } } } });
		await dispatch(deps, { task: "extrae los enlaces", tier: "fast" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls)).toEqual([...base(deps), "--model", "zai/glm-5.3-flash", "--thinking", "low"]);
	});
	it("param thinking/model explícitos ganan campo a campo sobre el tier", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { tiers: { fast: { model: "zai/glm-5.3-flash" } } } });
		await dispatch(deps, { task: "x", tier: "fast", thinking: "off" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls)).toEqual([...base(deps), "--model", "zai/glm-5.3-flash", "--thinking", "off"]);
		const { run: run2, calls: calls2 } = fakeRun(routes);
		const { deps: deps2 } = makeDeps({ run: run2, resourceDirs: resDirsFixture() });
		await dispatch(deps2, { task: "x", tier: "frontier", model: "openai/gpt-6-sol" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls2)).toEqual([...base(deps2), "--model", "openai/gpt-6-sol", "--thinking", "high"]);
	});
	it("explícitos sin tier → solo esos flags; config tiers sin tier → nada (el mapa solo aplica al pedir tier)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture(), config: { tiers: { fast: { model: "zai/x" } } } });
		await dispatch(deps, { task: "x", model: "zai/glm-5.4" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls)).toEqual([...base(deps), "--model", "zai/glm-5.4"]);
		const { run: run2, calls: calls2 } = fakeRun(routes);
		const { deps: deps2 } = makeDeps({ run: run2, resourceDirs: resDirsFixture(), config: { tiers: { fast: { model: "zai/x" } } } });
		await dispatch(deps2, { task: "x" }, { HERDR_ENV: "1" });
		expect(piArgsOf(calls2)).toEqual(base(deps2));
	});
	it("kind!=pi con tier, model o thinking → error temprano, CERO creaciones", async () => {
		for (const extra of [{ tier: "fast" as const }, { model: "zai/x" }, { thinking: "high" as const }]) {
			const { run, calls } = fakeRun(routes);
			const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
			await expect(dispatch(deps, { task: "x", kind: "claude", ...extra }, { HERDR_ENV: "1" })).rejects.toThrow(/tier\/model\/thinking.*kind "pi"/);
			expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
		}
	});
	it("model vacío/whitespace → error ANTES de crear tab", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { task: "x", model: "   " }, { HERDR_ENV: "1" })).rejects.toThrow(/model/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});
});

describe("dispatch — taskRef (encargo desde fichero)", () => {
	function encargoFile(content: string): { cwd: string; path: string } {
		const cwd = mkdtempSync(join(tmpdir(), "pi-dispatch-taskref-dsp-"));
		const path = join(cwd, "fabrica-clips.md");
		writeFileSync(path, content);
		return { cwd, path };
	}

	it("taskRef solo → el prompt al agente es el contenido del fichero; el record guarda ese encargo", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { cwd, path } = encargoFile("## Encargo: clips SEGA\n\nObjetivo: producir los clips.\n");
		const { deps } = makeDeps({ run, registry, cwd, resourceDirs: resDirsFixture() });
		const r = await dispatch(deps, { taskRef: path }, { HERDR_ENV: "1" });
		const promptCall = calls.find((c) => c.args[1] === "prompt")!;
		expect(promptCall.args[3]).toBe("## Encargo: clips SEGA\n\nObjetivo: producir los clips.");
		expect(registry.get(r.agent)!.task).toBe(promptCall.args[3]);
	});
	it("taskRef relativo al cwd del orquestador + task → fichero primero, notas de esta vez después; el nombre sale de la primera línea", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { cwd } = encargoFile("## Encargo: fabrica clips\n\nPasos…");
		const { deps } = makeDeps({ run, registry, cwd, resourceDirs: resDirsFixture() });
		const r = await dispatch(deps, { taskRef: "fabrica-clips.md", task: "Esta vez: SEGA." }, { HERDR_ENV: "1" });
		const promptCall = calls.find((c) => c.args[1] === "prompt")!;
		expect(promptCall.args[3]).toBe("## Encargo: fabrica clips\n\nPasos…\n\n## Notas de esta vez\nEsta vez: SEGA.");
		expect(r.agent).toBe("encargo-fabrica-clips");
	});
	it("taskRef inexistente → error claro con el path, CERO llamadas herdr", async () => {
		const { run, calls } = fakeRun(routes);
		const { cwd } = encargoFile("x");
		const { deps } = makeDeps({ run, cwd, resourceDirs: resDirsFixture() });
		await expect(dispatch(deps, { taskRef: "no-existe.md" }, { HERDR_ENV: "1" })).rejects.toThrow(/taskRef ilegible.*no-existe\.md/);
		expect(calls).toHaveLength(0);
	});
	it("sin task ni taskRef → error de validación, CERO llamadas herdr", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, {}, { HERDR_ENV: "1" })).rejects.toThrow(/task.*taskRef/);
		expect(calls).toHaveLength(0);
	});
});

describe("resolveBackend (spec 009 D2)", () => {
	it("auto: herdr con HERDR_ENV, local sin él; herdr forzado ok dentro de herdr", () => {
		expect(resolveBackend({ HERDR_ENV: "1" }, "auto")).toEqual({ mode: "herdr" });
		expect(resolveBackend({ HERDR_ENV: "1" }, "herdr")).toEqual({ mode: "herdr" });
	});
	it("auto sin HERDR_ENV → error que nombra el backend local como pendiente (R2)", () => {
		expect(() => resolveBackend({}, "auto")).toThrow(/local aún no implementado.*010|010.*local/);
	});
	it("herdr forzado sin HERDR_ENV → error descriptivo ANTES de side effects (R3)", () => {
		expect(() => resolveBackend({}, "herdr")).toThrow(/forzado.*HERDR_ENV/);
	});
	it("local explícito → error 010 aunque haya HERDR_ENV", () => {
		expect(() => resolveBackend({ HERDR_ENV: "1" }, "local")).toThrow(/local aún no implementado/);
		expect(() => resolveBackend({}, "local")).toThrow(/local aún no implementado/);
	});
});

describe("dispatch — gate de backend (spec 009 D2)", () => {
	it("sin HERDR_ENV y sin config (auto→local): error 010/local, CERO llamadas herdr", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "revisa el login" }, {})).rejects.toThrow(/local aún no implementado.*010|010.*local/);
		expect(calls).toHaveLength(0);
	});

	it("config backend 'herdr' sin HERDR_ENV: error de forzado ANTES de side effects", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, config: { backend: "herdr" } });
		await expect(dispatch(deps, { task: "revisa el login" }, {})).rejects.toThrow(/forzado.*HERDR_ENV/);
		expect(calls).toHaveLength(0);
	});

	it("config backend 'local' DENTRO de herdr: mismo error 010 (local no existe aún)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, config: { backend: "local" } });
		await expect(dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" })).rejects.toThrow(/local aún no implementado/);
		expect(calls).toHaveLength(0);
	});

	it("dentro de herdr sin config: flujo byte-idéntico (auto→herdr, mismo startCall)", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { deps, armedWith } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.agent).toBe("revisa-login");
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).toContain("--kind");
		expect(startCall.args[startCall.args.indexOf("--kind") + 1]).toBe("pi");
		expect(armedWith).toEqual(["revisa-login"]);
	});

	it("config backend 'herdr' dentro de herdr: dispatch OK", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry, config: { backend: "herdr" } });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(registry.get(r.agent)!.status).toBe("live");
	});
});

describe("dispatch — gates", () => {
	it("sin HERDR_ENV: throw ANTES de cualquier llamada herdr (cero side effects)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "revisa el login" }, {})).rejects.toThrow(/dispatch/i);
		expect(calls).toHaveLength(0);
	});

	it("task vacía: throw de validación sin tocar herdr", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "   " }, { HERDR_ENV: "1" })).rejects.toThrow(/task/i);
		expect(calls).toHaveLength(0);
	});

	it("name explicit colisionante: error sin crear tab", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent list": ok('{"result":{"agents":[{"name":"ya-existe","agent_status":"idle","pane_id":"w1:p1"}]}}'),
		});
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "x", name: "ya-existe" }, { HERDR_ENV: "1" })).rejects.toThrow(/ya-existe-2/);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});
});

describe("dispatch — worktree", () => {
	it("worktree true: crea rama+dir ANTES, tab arranca con cwd=worktree, record lleva worktree", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"git -C": ok("/w/repo"),
		});
		// fakeRun enruta por 2 primeros args; git va como file=git → mock aparte:
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
			if (args.includes("rev-parse")) return ok("/w/repo");
			return ok("");
			}
			return run(file, args, opts);
		};
		const registry = new Registry();
		const { deps } = makeDeps({ run: runBoth, registry });
		const r = await dispatch(deps, { task: "revisa el login", worktree: true, setupCommand: "none" }, { HERDR_ENV: "1" });
		expect(r.worktreePath).toBe("/w/.hd-worktrees/" + r.agent);
		expect(gitCalls[0].args).toContain("rev-parse");
		expect(gitCalls.find((c) => c.args[2] === "worktree")!.args).toContain("-b");
		const tabCall = calls.find((c) => c.args[1] === "create")!;
		expect(tabCall.args[tabCall.args.indexOf("--cwd") + 1]).toBe(r.worktreePath);
		expect(registry.get(r.agent)!.worktree).toEqual({ repo: "/w/repo", dir: r.worktreePath!, branch: `hd/${r.agent}` });
	});

	it("config worktree:true sin param → crea worktree (jerarquía config > builtin, issue #12)", async () => {
		const { run, calls } = fakeRun(routes);
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
				if (args.includes("rev-parse")) return ok("/w/repo");
				return ok("");
			}
			return run(file, args, opts);
		};
		const registry = new Registry();
		const { deps } = makeDeps({ run: runBoth, registry, config: { worktree: true } });
		const r = await dispatch(deps, { task: "revisa el login", setupCommand: "none" }, { HERDR_ENV: "1" });
		expect(r.worktreePath).toBe("/w/.hd-worktrees/" + r.agent);
		expect(gitCalls.find((c) => c.args[2] === "worktree")!.args).toContain("add");
		const tabCall = calls.find((c) => c.args[1] === "create")!;
		expect(tabCall.args[tabCall.args.indexOf("--cwd") + 1]).toBe(r.worktreePath);
		expect(registry.get(r.agent)!.worktree).toBeDefined();
	});

	it("config worktree:true + param worktree:false explícito → SIN worktree (param gana)", async () => {
		const { run } = fakeRun(routes);
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
				return ok("/w/repo");
			}
			return run(file, args, opts);
		};
		const { deps } = makeDeps({ run: runBoth, config: { worktree: true } });
		const r = await dispatch(deps, { task: "revisa el login", worktree: false }, { HERDR_ENV: "1" });
		expect(gitCalls).toHaveLength(0);
		expect(r.worktreePath).toBeUndefined();
	});

	it("sin config ni param → sin worktree (builtin false, 0 llamadas git)", async () => {
		const { run } = fakeRun(routes);
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
				return ok("/w/repo");
			}
			return run(file, args, opts);
		};
		const { deps } = makeDeps({ run: runBoth });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(gitCalls).toHaveLength(0);
		expect(r.worktreePath).toBeUndefined();
	});

	it("worktree y fallo en agent start: cleanup del huérfano + error lo menciona", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent start": { code: 1, stdout: "", stderr: "start-boom" },
		});
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
				if (args.includes("rev-parse")) return ok("/w/repo");
				if (args[2] === "status") return ok("");
				if (args[2] === "branch") return ok("* main\n  hd/revisa-login\n");
				return ok(""); // worktree add / worktree remove / branch -d
			}
			return run(file, args, opts);
		};
		const { deps } = makeDeps({ run: runBoth });
		await expect(dispatch(deps, { task: "revisa el login", worktree: true, setupCommand: "none" }, { HERDR_ENV: "1" })).rejects.toThrow(
			/start-boom[\s\S]*worktree/i,
		);
		expect(gitCalls.some((c) => c.args.includes("remove"))).toBe(true);
		expect(calls.filter((c) => c.args[1] === "close")).toHaveLength(1); // rollback del tab
	});

	it("worktree true en cwd no-git: error ANTES de crear topología", async () => {
		const { run, calls } = fakeRun(routes);
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") return { code: 128, stdout: "", stderr: "not a git repository" };
			return run(file, args, opts);
		};
		const { deps } = makeDeps({ run: runBoth });
		await expect(dispatch(deps, { task: "revisa", worktree: true }, { HERDR_ENV: "1" })).rejects.toThrow(/repo git/i);
		expect(calls.filter((c) => c.args[1] === "create")).toHaveLength(0);
	});

	describe("dispatch — setup (spec 003)", () => {
	/** Repo REAL en tmpdir con lockfiles (detección usa existsSync) + git/bash mockados. */
	function mkSetupDeps(o: {
		repoRoot: string;
		bash?: { code: number; stdout: string; stderr: string };
		registry?: import("../src/registry.ts").Registry;
		gitRoutes?: Record<string, { code: number; stdout: string; stderr?: string }>;
	}) {
		const { run, calls } = fakeRun({ ...routes, "bash -c": o.bash ?? ok("") });
		const gitCalls: { file: string; args: string[] }[] = [];
		const runBoth: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (file === "git") {
				gitCalls.push({ file, args });
				if (args.includes("rev-parse")) return ok(o.repoRoot);
				const r = o.gitRoutes?.[args[2] ?? ""];
				if (r) return { code: r.code, stdout: r.stdout, stderr: r.stderr ?? "" };
				return ok("");
			}
			return run(file, args, opts);
		};
		const registry = o.registry ?? new Registry();
		const { deps } = makeDeps({ run: runBoth, registry });
		return { deps, calls, gitCalls, registry };
	}

	function tmpRepo(files: string[]): string {
		const repo = mkdtempSync(join(tmpdir(), "pi-herdr-dsp-"));
		for (const f of files) writeFileSync(join(repo, f), "");
		return repo;
	}

	it("auto: pnpm gana sobre package-lock; setupNote + record + dispatch_agents; bash ANTES de tab", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml", "package-lock.json"]);
		const { deps, calls, registry } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" });
		expect(r.setupNote).toMatch(/setup OK \(pnpm install --frozen-lockfile, \d+s\)/);
		expect(registry.get(r.agent)!.setupCommand).toBe("pnpm install --frozen-lockfile");
		expect(listDispatches(deps)).toContain("setup pnpm install --frozen-lockfile");
		expect(dispatchReport(r)).toContain("setup OK");
		const bashIdx = calls.findIndex((c) => c.file === "bash");
		const tabIdx = calls.findIndex((c) => c.args[1] === "create");
		expect(bashIdx).toBeGreaterThan(-1);
		expect(bashIdx).toBeLessThan(tabIdx); // foco de revisión 5
		expect(r.worktreePath).toContain(".hd-worktrees");
	});

	it("auto: repo con uv.lock → el setup ejecuta uv sync --locked y NO falla con «sin lockfile conocido» (issue #30)", async () => {
		const repo = tmpRepo(["uv.lock", "pyproject.toml"]);
		const { deps, calls, registry } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" });
		expect(r.setupNote).toMatch(/setup OK \(uv sync --locked, \d+s\)/);
		expect(registry.get(r.agent)!.setupCommand).toBe("uv sync --locked");
		const bashIdx = calls.findIndex((c) => c.file === "bash");
		expect(calls[bashIdx].args).toEqual(["-c", "uv sync --locked"]);
		expect(bashIdx).toBeLessThan(calls.findIndex((c) => c.args[1] === "create")); // setup ANTES de tab
	});

	it("setup en cola tras otro setup: la nota desglosa la espera (minor 4, issue #18)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps } = mkSetupDeps({ repoRoot: repo });
		const { gate, release } = deferred();
		const held = serializeSetup(() => gate); // retiene el mutex en-proceso (spec D6)
		const dispatched = dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" });
		await new Promise((r) => setTimeout(r, 1_500)); // el setup del dispatch espera en cola (margen holgado sobre el umbral)
		release();
		await held;
		const r = await dispatched;
		expect(r.setupNote).toMatch(/setup OK \(pnpm install --frozen-lockfile, \d+s — \d+s esperando otro setup\)/);
	});

	it("monorepo: cwd en subdir, lockfile en la RAÍZ → detecta igual (foco de revisión 1)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(
			deps,
			{ task: "revisa el login", worktree: true, cwd: join(repo, "packages", "x") },
			{ HERDR_ENV: "1" },
		);
		expect(r.setupNote).toMatch(/pnpm install --frozen-lockfile/);
	});

	it("literal explícito gana sobre lockfiles (R2)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(
			deps,
			{ task: "revisa el login", worktree: true, setupCommand: "npm install" },
			{ HERDR_ENV: "1" },
		);
		expect(r.setupNote).toMatch(/setup OK \(npm install, \d+s\)/);
	});

	it("kind≠pi + setupCommand: permitido sin gate (el setup prepara el worktree, no al agente — minor 5, issue #18)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(
			deps,
			{ task: "revisa el login", kind: "claude", worktree: true, setupCommand: "npm install" },
			{ HERDR_ENV: "1" },
		);
		expect(r.setupNote).toMatch(/setup OK \(npm install, \d+s\)/);
	});

	it("none: sin bash ni note — behavior actual (R3)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps, calls } = mkSetupDeps({ repoRoot: repo });
		const r = await dispatch(
			deps,
			{ task: "revisa el login", worktree: true, setupCommand: "none" },
			{ HERDR_ENV: "1" },
		);
		expect(r.setupNote).toBeUndefined();
		expect(calls.find((c) => c.file === "bash")).toBeUndefined();
	});

	it("auto sin lockfile conocido: error lista los 6 ficheros (uv.lock incluido) + hint none, CERO side effects (R4, issue #30)", async () => {
		const repo = tmpRepo(["Cargo.lock"]);
		const { deps, calls, gitCalls } = mkSetupDeps({ repoRoot: repo });
		await expect(dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" })).rejects.toThrow(
			/pnpm-lock\.yaml[\s\S]*bun\.lock[\s\S]*bun\.lockb[\s\S]*yarn\.lock[\s\S]*uv\.lock[\s\S]*package-lock\.json[\s\S]*none/s,
		);
		expect(gitCalls.find((c) => c.args[2] === "worktree")).toBeUndefined();
		expect(calls.find((c) => c.args[1] === "create")).toBeUndefined();
	});

	it("\"\" → error de validación, cero side effects (D1)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps, calls, gitCalls } = mkSetupDeps({ repoRoot: repo });
		await expect(
			dispatch(deps, { task: "revisa el login", worktree: true, setupCommand: "" }, { HERDR_ENV: "1" }),
		).rejects.toThrow(/no válido/);
		expect(gitCalls).toHaveLength(0);
		expect(calls.find((c) => c.args[1] === "create")).toBeUndefined();
	});

	it("setup falla (exit 1): aborta ANTES de tab/agente, rollback elimina worktree, error con comando+exit+tail (R6)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps, calls, gitCalls } = mkSetupDeps({
			repoRoot: repo,
			bash: { code: 1, stdout: "", stderr: "EFAIL tail" },
			gitRoutes: { branch: { code: 0, stdout: "* main\n  hd/revisa-login\n" } },
		});
		await expect(dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" })).rejects.toThrow(
			/pnpm install --frozen-lockfile[\s\S]*exit 1[\s\S]*EFAIL tail[\s\S]*eliminado en rollback/,
		);
		expect(calls.find((c) => c.args[1] === "create")).toBeUndefined(); // sin tab
		expect(calls.find((c) => c.args[1] === "start")).toBeUndefined(); // sin agente
		expect(gitCalls.some((c) => c.args.includes("remove"))).toBe(true);
		expect(gitCalls.some((c) => c.args.includes("-d"))).toBe(true);
	});

	it("setup falla y worktree quedó dirty: CONSERVADO, sin worktree remove (foco de revisión 2)", async () => {
		const repo = tmpRepo(["pnpm-lock.yaml"]);
		const { deps, gitCalls } = mkSetupDeps({
			repoRoot: repo,
			bash: { code: 1, stdout: "", stderr: "EFAIL" },
			gitRoutes: { status: { code: 0, stdout: " M generado.ts" } },
		});
		await expect(dispatch(deps, { task: "revisa el login", worktree: true }, { HERDR_ENV: "1" })).rejects.toThrow(
			/CONSERVADO: dirty/,
		);
		expect(gitCalls.some((c) => c.args.includes("remove"))).toBe(false);
	});

	it("sin worktree: literal/auto → error temprano (R5); none/omitido → dispatch normal", async () => {
		const { deps } = makeDeps({ run: fakeRun(routes).run });
		await expect(
			dispatch(deps, { task: "revisa el login", setupCommand: "npm ci" }, { HERDR_ENV: "1" }),
		).rejects.toThrow(/worktree/);
		await expect(
			dispatch(deps, { task: "revisa el login dos", setupCommand: "auto" }, { HERDR_ENV: "1" }),
		).rejects.toThrow(/worktree/);
		const rNone = await dispatch(
			deps,
			{ task: "revisa el login tres", setupCommand: "none" },
			{ HERDR_ENV: "1" },
		);
		expect(rNone.agent).toBeTruthy();
		const rOmit = await dispatch(deps, { task: "revisa el login cuatro" }, { HERDR_ENV: "1" });
		expect(rOmit.setupNote).toBeUndefined();
	});
});

	it("prompt inicial agent_blocked → DispatchResult.initialBlocked true y el content de dispatch lo menciona", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" } });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.agent).toBe("revisa-login");
		expect(r.initialBlocked).toBe(true);
		expect(dispatchReport(r)).toMatch(/blocked/i);
	});

	it("dispatchReport sin blocked: mensaje normal sin mención a aprobación", () => {
		const normal: DispatchResult = { agent: "impl-x", paneId: "w4:p4M", taskId: "hd-1" };
		expect(dispatchReport(normal)).toMatch(/Despachado impl-x/);
		expect(dispatchReport(normal)).not.toMatch(/blocked/i);
	});

	it("taskId deriva del registry: restaurado hd-5 → nuevo es hd-6 (sin duplicar)", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		registry.adopt({ ...baseRecord, agent: "previo", taskId: "hd-5", status: "closed" });
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.taskId).toBe("hd-6");
	});

	it("slug que colisiona con record CERRADO del registry → sufijo, historia preservada", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		registry.adopt({ ...baseRecord, agent: "revisa-login", taskId: "hd-1", status: "closed" });
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.agent).toBe("revisa-login-2");
		expect(registry.get("revisa-login")!.status).toBe("closed"); // historia intacta
		expect(registry.get("revisa-login-2")!.status).toBe("live");
	});

	it("union con agentes VIVOS: sufijo que caería sobre un vivo de OTRA sesión → siguiente libre (revisor #1)", async () => {
		// agentList: "revisa-login-2" VIVO (de otra sesión); registry: "revisa-login" cerrado
		const { run } = fakeRun({
			...routes,
			"agent list": ok('{"result":{"agents":[{"name":"revisa-login-2","agent_status":"idle","pane_id":"w1:p1"}]}}'),
		});
		const registry = new Registry();
		registry.adopt({ ...baseRecord, agent: "revisa-login", taskId: "hd-1", status: "closed" });
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.agent).toBe("revisa-login-3");
	});

	it("agotamiento de sufijos (-2..-99 ocupados) → error claro, no pisado silencioso", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		registry.adopt({ ...baseRecord, agent: "revisa-login", status: "closed" });
		for (let i = 2; i <= 99; i++) {
			registry.adopt({ ...baseRecord, agent: `revisa-login-${i}`, status: "closed" });
		}
		const { deps } = makeDeps({ run, registry });
		await expect(dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" })).rejects.toThrow(/98 colisiones|nombre libre/);
	});
});

describe("dispatch — topologías", () => {
	it("pane: split derecha del actual, record target = paneId, args exactos", async () => {
		const { run, calls } = fakeRun({ ...routes, "pane split": ok(fx("pane-split")) });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login", topology: "pane" }, { HERDR_ENV: "1" });
		expect(r.paneId).toBe("w4:p5A");
		expect(calls.find((c) => c.args[1] === "split")!.args).toEqual([
			"pane",
			"split",
			"--current",
			"--direction",
			"right",
			"--cwd",
			"/repo",
		]);
		expect(registry.get(r.agent)).toMatchObject({ topology: "pane", targetId: "w4:p5A", paneId: "w4:p5A" });
	});

	it("workspace: create con label=name y --no-focus, record target = workspaceId", async () => {
		const { run, calls } = fakeRun({ ...routes, "workspace create": ok(fx("workspace-create")) });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login", topology: "workspace" }, { HERDR_ENV: "1" });
		expect(r.paneId).toBe("w5:p1");
		const wsCall = calls.find((c) => c.args[1] === "create")!;
		expect(wsCall.args).toContain("--no-focus");
		expect(wsCall.args[wsCall.args.indexOf("--label") + 1]).toBe(r.agent);
		expect(registry.get(r.agent)).toMatchObject({ topology: "workspace", targetId: "w5", paneId: "w5:p1" });
	});

	it("prompt falla en topology pane: rollback cierra el PANE (no un tab)", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"pane split": ok(fx("pane-split")),
			"agent prompt": { code: 1, stdout: "", stderr: "boom" },
		});
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "revisa el login", topology: "pane" }, { HERDR_ENV: "1" })).rejects.toThrow(/boom/);
		expect(calls.filter((c) => c.args[1] === "close").map((c) => c.args)).toEqual([["pane", "close", "w4:p5A"]]);
	});
});

describe("dispatch — happy path tab", () => {
	it("secuencia completa: list→tab create (label=name, no-focus, cwd)→start(pi)→prompt(sin wait)→registry→arm", async () => {
		const { run, calls } = fakeRun(routes);
		const registry = new Registry();
		const { deps, armedWith } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "Revisa el login del admin" }, { HERDR_ENV: "1" });

		expect(r.agent).toBe("revisa-login-admin");
		expect(r.paneId).toBe("w4:p4M");
		expect(r.taskId).toMatch(/^hd-/);
		expect(r.worktreePath).toBeUndefined();

		const promptCall = calls.find((c) => c.args[1] === "prompt")!;
		expect(promptCall.args).not.toContain("--wait");
		expect(promptCall.args).not.toContain("--until");
		expect(promptCall.args).toContain("Revisa el login del admin");

		const rec = registry.get("revisa-login-admin")!;
		expect(rec).toMatchObject({
			agent: "revisa-login-admin",
			topology: "tab",
			targetId: "w4:t4K",
			paneId: "w4:p4M",
			cwd: "/repo",
			keepOpen: false,
			status: "live",
		});
		expect(armedWith).toEqual(["revisa-login-admin"]);
	});

	it("cwd default viene de deps.cwd y viaja al tab create", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run, cwd: "/otro/repo" });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		const tabCall = calls.find((c) => c.args[1] === "create")!;
		expect(tabCall.args).toContain("/otro/repo");
	});

	it("kind configurable (default pi)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await dispatch(deps, { task: "revisa", kind: "claude" }, { HERDR_ENV: "1" });
		const startCall = calls.find((c) => c.args[1] === "start")!;
		expect(startCall.args).toContain("--kind");
		expect(startCall.args[startCall.args.indexOf("--kind") + 1]).toBe("claude");
	});

	it("prompt inicial devuelve agent_blocked: dispatch sigue (llega como evento)", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" } });
		const registry = new Registry();
		const { deps, armedWith } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(r.agent).toBe("revisa-login");
		expect(armedWith).toHaveLength(1);
		expect(registry.get("revisa-login")!.status).toBe("live");
	});

	it("prompt falla inesperado: cierra el tab creado, no registra y propaga", async () => {
		const { run, calls } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "boom" } });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		await expect(dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" })).rejects.toThrow(/boom/);
		const closes = calls.filter((c) => c.args[1] === "close");
		expect(closes.map((c) => c.args)).toEqual([["tab", "close", "w4:t4K"]]);
		expect(registry.list()).toHaveLength(0);
	});
});

describe("dispatch — topología de la sesión, no la enfocada (issue #11)", () => {
	it("topology tab con HERDR_WORKSPACE_ID: tab create lleva --workspace <id> antes de --cwd", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w13" });
		expect(calls.find((c) => c.args[1] === "create")!.args).toEqual([
			"tab", "create", "--workspace", "w13", "--cwd", "/repo", "--label", "revisa-login", "--no-focus",
		]);
	});

	it("topology pane con HERDR_PANE_ID: split con PANE_ID posicional, SIN --current", async () => {
		const { run, calls } = fakeRun({ ...routes, "pane split": ok(fx("pane-split")) });
		const { deps } = makeDeps({ run });
		await dispatch(deps, { task: "revisa el login", topology: "pane" }, { HERDR_ENV: "1", HERDR_PANE_ID: "w13:pW" });
		expect(calls.find((c) => c.args[1] === "split")!.args).toEqual([
			"pane", "split", "w13:pW", "--direction", "right", "--cwd", "/repo",
		]);
	});

	it("env sin HERDR_WORKSPACE_ID/HERDR_PANE_ID: args byte-idénticos a los actuales (backwards compat)", async () => {
		const { run, calls } = fakeRun({ ...routes, "pane split": ok(fx("pane-split")) });
		const { deps } = makeDeps({ run });
		await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		expect(calls.find((c) => c.args[1] === "create")!.args).toEqual([
			"tab", "create", "--cwd", "/repo", "--label", "revisa-login", "--no-focus",
		]);
		await dispatch(deps, { task: "arregla el pago", topology: "pane" }, { HERDR_ENV: "1" });
		expect(calls.find((c) => c.args[1] === "split")!.args).toEqual([
			"pane", "split", "--current", "--direction", "right", "--cwd", "/repo",
		]);
	});

	it("topology workspace ignora HERDR_WORKSPACE_ID/HERDR_PANE_ID: workspace create sin cambios (non-goal)", async () => {
		const { run, calls } = fakeRun({ ...routes, "workspace create": ok(fx("workspace-create")) });
		const { deps } = makeDeps({ run });
		await dispatch(
			deps,
			{ task: "revisa el login", topology: "workspace" },
			{ HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w13", HERDR_PANE_ID: "w13:pW" },
		);
		expect(calls.find((c) => c.args[1] === "create")!.args).toEqual([
			"workspace", "create", "--cwd", "/repo", "--label", "revisa-login", "--no-focus",
		]);
	});
});

describe("dispatch — rollback con close fallido (issue #9)", () => {
	it("start lanza y close de rollback también: el Error menciona AMBOS fallos", async () => {
		const { run, calls } = fakeRun({
			...routes,
			"agent start": { code: 1, stdout: "", stderr: "start-boom" },
			"tab close": { code: 1, stdout: "", stderr: "close-boom" },
		});
		const { deps } = makeDeps({ run });
		await expect(dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" })).rejects.toThrow(
			/start-boom[\s\S]*close de tab w4:t4K falló[\s\S]*close-boom[\s\S]*revisa la tab/,
		);
		expect(calls.filter((c) => c.args[1] === "close")).toHaveLength(1); // close intentado
	});

	it("close de rollback OK: el error solo menciona el fallo original, sin nota de close", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "boom" } });
		const { deps } = makeDeps({ run });
		let msg = "no lanzó";
		try {
			await dispatch(deps, { task: "revisa el login" }, { HERDR_ENV: "1" });
		} catch (e) {
			msg = (e as Error).message;
		}
		expect(msg).toMatch(/boom/);
		expect(msg).not.toMatch(/close de tab/);
	});
});

describe("dispatch — taskId bajo concurrencia (issue #6)", () => {
	/** RunFn con barrera: el n-ésimo `agent prompt` espera a que lleguen todos
	 * los esperados antes de resolver → máximo solape entre dispatch en vuelo. */
	function barrierRun(routes: Record<string, { code: number; stdout: string; stderr?: string }>, expected: number) {
		const { run, calls } = fakeRun(routes);
		let inFlight = 0;
		const wrapped: import("../src/herdr.ts").RunFn = async (file, args, opts) => {
			if (args.slice(0, 2).join(" ") === "agent prompt") {
				inFlight++;
				while (inFlight < expected) await new Promise((r) => setTimeout(r, 5));
			}
			return run(file, args, opts);
		};
		return { run: wrapped, calls };
	}

	it("dos dispatch() lanzados concurrentes (Promise.all, registry compartido) → taskIds distintos", async () => {
		const { run } = barrierRun(routes, 2);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		const [a, b] = await Promise.all([
			dispatch(deps, { task: "revisa el login", name: "uno" }, { HERDR_ENV: "1" }),
			dispatch(deps, { task: "arregla el pago", name: "dos" }, { HERDR_ENV: "1" }),
		]);
		expect(new Set([a.taskId, b.taskId]).size).toBe(2);
		expect([a.taskId, b.taskId].sort()).toEqual(["hd-1", "hd-2"]);
		expect(registry.get("uno")!.taskId).not.toBe(registry.get("dos")!.taskId);
	});
});

describe("waitArgs (herdr agent wait) — issue #7", () => {
	it("fase settle: sin --until (herdr matchea idle|done|blocked por defecto)", () => {
		expect(waitArgs("t", "settle")).toEqual(["agent", "wait", "t"]);
	});

	it("fase arm: --until working blocked done — confirma arranque, captura done/blocked tempranos", () => {
		expect(waitArgs("t", "arm")).toEqual([
			"agent", "wait", "t", "--until", "working", "--until", "blocked", "--until", "done",
		]);
	});

	it("fase rearm: --until working blocked — JAMÁS done/idle (flood, finding 1 revisión #7)", () => {
		expect(waitArgs("t", "rearm")).toEqual([
			"agent", "wait", "t", "--until", "working", "--until", "blocked",
		]);
	});

	it("fase rearmBlocked: --until working idle done — JAMÁS blocked (hot-loop, issue #8)", () => {
		expect(waitArgs("t", "rearmBlocked")).toEqual([
			"agent", "wait", "t", "--until", "working", "--until", "idle", "--until", "done",
		]);
	});
});

describe("dispatch — linaje dagr (spec 005 D3)", () => {
	function envOf(args: string[]): Record<string, string> {
		const out: Record<string, string> = {};
		for (let i = 0; i < args.length; i++) {
			if (args[i] === "--env") {
				const [k, v] = args[i + 1]!.split("=");
				out[k!] = v!;
			}
		}
		return out;
	}

	it("reserve ANTES de tab create; born tras registry.add con título y estado real", async () => {
		const { run, calls } = fakeRun(routes);
		const { hook, calls: dc } = dagrFake();
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		deps.dagr = hook;
		await dispatch(deps, { task: "construye el login\nmás contexto" }, { HERDR_ENV: "1" });
		const reserveAt = dc.findIndex((c) => c.what === "reserve");
		const tabAt = calls.findIndex((c) => c.args[1] === "create");
		expect(reserveAt).toBeGreaterThanOrEqual(0);
		expect(tabAt).toBeGreaterThan(reserveAt);
		const tabArgs = calls[tabAt]!.args;
		const born = dc.find((c) => c.what === "born")!.arg as { agent: string; paneId: string; title: string; blocked: boolean };
		expect(envOf(tabArgs)).toEqual({ DAGR_RUN: "/st/nyx/s0.json", DAGR_TASK: `${born.agent}-1` });
		expect(calls[tabAt]!.args).toContain("--env");
		expect(born.agent).toBe("construye-login-mas");
		expect(born.paneId).toBe("w4:p4M");
		expect(born.title).toBe("construye el login");
		expect(born.blocked).toBe(false);
		expect(registry.get("construye-login-mas")).toBeDefined();
	});

	it("initialBlocked → born con blocked:true", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" } });
		const { hook, calls: dc } = dagrFake();
		const { deps } = makeDeps({ run });
		deps.dagr = hook;
		await dispatch(deps, { task: "tarea que bloquea" }, { HERDR_ENV: "1" });
		const born = dc.find((c) => c.what === "born")!.arg as { blocked: boolean };
		expect(born.blocked).toBe(true);
	});

	it("fallo post-reserva (agent start) → release, CERO born, sin env colgante", async () => {
		const { run } = fakeRun({ ...routes, "agent start": { code: 1, stdout: "boom", stderr: "no pane" } });
		const { hook, calls: dc } = dagrFake();
		const { deps } = makeDeps({ run });
		deps.dagr = hook;
		await expect(dispatch(deps, { task: "tarea x" }, { HERDR_ENV: "1" })).rejects.toThrow(/boom|no pane/);
		expect(dc.some((c) => c.what === "release")).toBe(true);
		expect(dc.some((c) => c.what === "born")).toBe(false);
	});

	it("sin hook (dagr off): cero --env, behavior idéntico (A5)", async () => {
		const { run, calls } = fakeRun(routes);
		const { deps } = makeDeps({ run });
		await dispatch(deps, { task: "tarea normal" }, { HERDR_ENV: "1" });
		const tabArgs = calls.find((c) => c.args[1] === "create")!.args;
		expect(tabArgs.some((a) => a === "--env")).toBe(false);
	});

	it("las 3 topologías reciben el env", async () => {
		const { hook } = dagrFake();
		for (const topology of ["tab", "pane", "workspace"] as const) {
			const extra = {
				"pane split": ok(fx("pane-split")),
				"workspace create": ok(fx("workspace-create")),
			};
			const { run, calls } = fakeRun({ ...routes, ...extra });
			const { deps } = makeDeps({ run });
			deps.dagr = hook;
			await dispatch(deps, { task: "tarea t", topology }, { HERDR_ENV: "1" });
			const create = calls.find((c) => ["create", "split"].includes(c.args[1] ?? ""))!;
			expect(envOf(create.args).DAGR_RUN).toBe("/st/nyx/s0.json");
		}
	});

	it("kind!=pi: env inyectado igual (linaje no es de pi) aunque piArgs=[]", async () => {
		const { run, calls } = fakeRun(routes);
		const { hook } = dagrFake();
		const { deps } = makeDeps({ run });
		deps.dagr = hook;
		await dispatch(deps, { task: "tarea claude", kind: "claude" }, { HERDR_ENV: "1" });
		const start = calls.find((c) => c.args[1] === "start")!;
		expect(start.args).not.toContain("--");
		const tabArgs = calls.find((c) => c.args[1] === "create")!.args;
		expect(envOf(tabArgs).DAGR_TASK).toBe("tarea-claude-1");
	});
});

describe("dispatch — task/kind en el record (spec 007 D9)", () => {
	it("dispatch exitoso → record con task completa (trimada) y kind effective; el entry persiste ambos", async () => {
		const { run } = fakeRun(routes);
		// host real del patrón del repo: el appendEntry graba el spread de rec
		const appended: { customType: string; data?: unknown }[] = [];
		const registry = new Registry({ appendEntry: (customType, data) => appended.push({ customType, data }) });
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "  Revisa el login del admin  ", kind: "claude" }, { HERDR_ENV: "1" });
		const rec = registry.get(r.agent)!;
		expect(rec.task).toBe("Revisa el login del admin"); // trimada en dispatch, texto COMPLETO
		expect(rec.kind).toBe("claude");
		// R15: la persistencia viaja en el entry (spread de add)
		const entryData = appended[0]!.data as import("../src/registry.ts").DispatchRecord;
		expect(entryData.task).toBe("Revisa el login del admin");
		expect(entryData.kind).toBe("claude");
	});

	it("kind default (builtin pi) también persiste en el record", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		const r = await dispatch(deps, { task: "arregla el pago" }, { HERDR_ENV: "1" });
		expect(registry.get(r.agent)!.kind).toBe("pi");
	});
});

describe("dispatch_prompt — grabado dagr (spec 005 D1)", () => {
	it("submitted → hook.prompt con el texto del prompt", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		const { hook, calls } = dagrFake();
		deps.dagr = hook;
		await promptAgent(deps, "impl-x", "ahora los tests\ncon detalle");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.arg).toEqual(["impl-x", "ahora los tests\ncon detalle"]);
	});

	it("agent_blocked → hook.blocked, SIN nuevo intento", async () => {
		const { run } = fakeRun({ ...routes, "agent prompt": { code: 1, stdout: "", stderr: "agent_blocked" } });
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		const { hook, calls } = dagrFake();
		deps.dagr = hook;
		await promptAgent(deps, "impl-x", "sigue");
		expect(calls.map((c) => c.what)).toEqual(["blocked"]);
	});

	it("sin hook: prompt funciona igual (regresión)", async () => {
		const { run } = fakeRun(routes);
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add(baseRecord);
		const msg = await promptAgent(deps, "impl-x", "sigue");
		expect(msg).toMatch(/impl-x/);
	});

	it("prompt con interrupt crea el intento como cualquier prompt (spec 006 D6)", async () => {
		const { run } = fakeRun({
			...routes,
			"agent get": ok(agentGetJson("working")),
			"agent send-keys": ok('{"result":{"type":"ok"}}'),
		});
		const registry = new Registry();
		const { deps } = makeDeps({ run, registry });
		registry.add({ ...baseRecord });
		const { hook, calls } = dagrFake();
		deps.dagr = hook;
		await promptAgent(deps, "impl-x", "para el test y reporta", true);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.arg).toEqual(["impl-x", "para el test y reporta"]);
	});
});
