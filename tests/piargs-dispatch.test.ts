/**
 * `herdr_dispatch` with the pi CLI flags (#39): what the child pi is started
 * with (`agent.start {args}`), resolved from param > config > builtin, and the
 * validations that must fail BEFORE anything is created.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { dispatch, planDispatch } from "../src/intents/dispatch.ts";
import { createLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { worktreeEnv } from "./worktree-env.ts";

let fake: FakeHerdr | undefined;
const feeds: InvalidationFeed[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
	for (const feed of feeds.splice(0)) feed.stop();
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

/** A temporary pi agent dir (<agentDir>) with its own home, so nothing of the real user is read. */
function agentHome(opts: { stateExt?: boolean; self?: boolean } = {}): { agentDir: string; home: string; selfExtension: string; stateExt: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr39-"));
	tmpDirs.push(base);
	const agentDir = join(base, "agent");
	const home = join(base, "home");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(home, { recursive: true });
	const stateExt = join(agentDir, "extensions", "herdr-agent-state.ts");
	if (opts.stateExt) writeFileSync(stateExt, "// herdr state integration\n");
	const selfExtension = join(base, "pi-herdr", "index.ts");
	if (opts.self) {
		mkdirSync(join(base, "pi-herdr"), { recursive: true });
		writeFileSync(selfExtension, "// herdr-tools\n");
	}
	return { agentDir, home, selfExtension, stateExt };
}

interface Rig {
	env: Record<string, string | undefined>;
	agent: ReturnType<typeof agentHome>;
	run(args: Record<string, unknown>): ReturnType<typeof dispatch>;
	plan(args: Record<string, unknown>): ReturnType<typeof planDispatch>;
	notes: LifecycleNotification[];
}

function rig(server: FakeHerdr, agent: ReturnType<typeof agentHome> = agentHome()): Rig {
	const env = { ...IN_HERDR, HOME: agent.home, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), settleLines: 20, onWatchedChanged: () => feed.refresh() });
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		onInvalidate: () => lifecycle.invalidate(),
		debounceMs: 10,
		reconnectDelaysMs: [5, 5, 5],
	});
	feeds.push(feed);
	const dispatchEnv = { env, cwd: "/tmp", registry, lifecycle, feed, agentDir: agent.agentDir, selfExtension: agent.selfExtension, ...worktreeEnv(client) };
	return {
		env,
		agent,
		notes,
		run: (args) => dispatch(client, args, dispatchEnv),
		plan: (args) => planDispatch(args, dispatchEnv),
	};
}

/** The args of every `agent.start` the fake received. */
const startArgs = (server: FakeHerdr): string[][] => server.requests.filter((r) => r.method === "agent.start").map((r) => r.params.args as string[]);

const effects = (server: FakeHerdr): string[] => server.requests.filter((r) => /create|split|start|prompt/.test(r.method)).map((r) => r.method);

describe("herdr_dispatch: pi flags — the child's argv", () => {
	it("tier fast + extensions false → the child starts with --thinking low and --no-extensions + state integration + this very extension injected", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome({ stateExt: true, self: true });
		const r = rig(fake, agent);
		await r.run({ task: "uno dos tres", tier: "fast" });
		expect(startArgs(fake)).toEqual([["--no-skills", "--no-extensions", "-e", agent.stateExt, "-e", agent.selfExtension, "--no-context-files", "--thinking", "low"]]);
	});
});

describe("herdr_dispatch: pi flags — param > config > builtin", () => {
	it("tier frontier + model explícito → --model del param y --thinking high del tier; sin tier ni explícitos → ningún flag de modelo", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "uno dos tres", tier: "frontier", model: "openai/gpt-6-sol" });
		await r.run({ task: "cuatro cinco seis", tier: "frontier", model: "openai/gpt-6-sol", thinking: "off" });
		await r.run({ task: "siete ocho nueve" });
		expect(startArgs(fake)).toEqual([
			["--no-skills", "--no-extensions", "--no-context-files", "--model", "openai/gpt-6-sol", "--thinking", "high"],
			["--no-skills", "--no-extensions", "--no-context-files", "--model", "openai/gpt-6-sol", "--thinking", "off"],
			["--no-skills", "--no-extensions", "--no-context-files"],
		]);
	});

	it("skills lista (nombres resueltos a paths) + extensions lista + contextFiles + appendSystemPrompt → el orden de la spec; las integraciones siempre al final de las -e", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome({ stateExt: true, self: true });
		mkdirSync(join(agent.agentDir, "skills", "triage"), { recursive: true });
		writeFileSync(join(agent.agentDir, "skills", "triage", "SKILL.md"), "---\nname: triage\n---\n");
		writeFileSync(join(agent.agentDir, "extensions", "loc.ts"), "// loc\n");
		const r = rig(fake, agent);
		await r.run({ task: "uno dos tres", skills: ["triage"], extensions: ["loc"], contextFiles: true, appendSystemPrompt: "sé breve", tier: "fast" });
		expect(startArgs(fake)).toEqual([
			[
				"--no-skills",
				"--skill",
				join(agent.agentDir, "skills", "triage", "SKILL.md"),
				"--no-extensions",
				"-e",
				join(agent.agentDir, "extensions", "loc.ts"),
				"-e",
				agent.stateExt,
				"-e",
				agent.selfExtension,
				"--append-system-prompt",
				"sé breve",
				"--thinking",
				"low",
			],
		]);
	});

	it("extensions: true → herencia nativa: ni --no-extensions ni inyecciones", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome({ stateExt: true, self: true });
		const r = rig(fake, agent);
		await r.run({ task: "uno dos tres", extensions: true });
		expect(startArgs(fake)).toEqual([["--no-skills", "--no-context-files"]]);
	});

	const noEffect = (args: Record<string, unknown>, error: RegExp, agent = agentHome()) => async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, agent);
		await expect(r.run(args)).rejects.toThrow(error);
		expect(effects(fake)).toEqual([]);
		expect(fake.requests.map((q) => q.method)).not.toContain("session.snapshot");
	};

	it("skills con un nombre inexistente → error que lo nombra y lista las disponibles, sin tab.create ni agent.start", async () => {
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "skills", "triage"), { recursive: true });
		writeFileSync(join(agent.agentDir, "skills", "triage", "SKILL.md"), "---\nname: triage\n---\n");
		await noEffect({ task: "uno dos tres", skills: ["zzz", "triage"] }, /herdr-tools: herdr_dispatch skills — "zzz" no encontrada \(buscada en .*\) — disponibles: triage; o pasa un path$/, agent)();
	});

	it("kind ≠ pi con flags de pi → error de validación sin efectos; con kind pi los flags se aplican", async () => {
		await noEffect({ task: "uno dos tres", kind: "claude", tier: "fast", skills: true }, /herdr-tools: herdr_dispatch skills\/tier — solo aplican a kind "pi" \(pedido: "claude"\): son flags de la CLI de pi\. Quita esos params o usa kind pi/)();
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "uno dos tres", kind: "claude" });
		await r.run({ task: "uno dos tres", kind: "pi", tier: "fast" });
		expect(startArgs(fake)).toEqual([[], ["--no-skills", "--no-extensions", "--no-context-files", "--thinking", "low"]]);
	});

	it("thinking fuera de lista, tier fuera de lista, model/appendSystemPrompt vacíos → error sin efectos", async () => {
		await noEffect({ task: "uno dos tres", thinking: "ultra" }, /herdr-tools: herdr_dispatch thinking — "ultra" fuera de lista — válidos: off\|minimal\|low\|medium\|high\|xhigh\|max/)();
		await noEffect({ task: "uno dos tres", tier: "turbo" }, /herdr-tools: herdr_dispatch tier — "turbo" desconocido — válidos: frontier\|standard\|fast/)();
		await noEffect({ task: "uno dos tres", model: " " }, /herdr-tools: herdr_dispatch model — vacío — quítalo o da un valor/)();
		await noEffect({ task: "uno dos tres", appendSystemPrompt: "" }, /herdr-tools: herdr_dispatch appendSystemPrompt — vacío — quítalo o da un valor/)();
	});
});

describe("herdr_dispatch: config herdr-tools.json", () => {
	const CONFIG_PATH = (agent: ReturnType<typeof agentHome>) => join(agent.agentDir, "extensions-config", "herdr-tools.json");

	it("topology pane en config, sin parámetro → pane.split; con topology explícito → gana el parámetro; recargado en cada despacho (editado a mano → el siguiente lo ve)", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "extensions-config"), { recursive: true });
		const r = rig(fake, agent);
		await r.run({ task: "uno dos tres" });
		writeFileSync(CONFIG_PATH(agent), JSON.stringify({ topology: "pane", keepOpen: true }));
		const fromConfig = await r.run({ task: "cuatro cinco seis" });
		const explicit = await r.run({ task: "siete ocho nueve", topology: "tab" });
		expect(fake.requests.filter((q) => q.method === "pane.split").map((q) => q.params.target_pane_id)).toEqual(["w1:p1"]);
		expect(fake.requests.filter((q) => q.method === "tab.create")).toHaveLength(2);
		expect(fromConfig.keepOpen).toBe(true);
		expect(explicit.keepOpen).toBe(true); // keepOpen still from the config
		// Edited by hand between two dispatches: the next one reads it again — here to its own error, before any effect
		writeFileSync(CONFIG_PATH(agent), JSON.stringify({ topology: "pane", keepOpen: true, skills: ["triage"] }));
		await expect(r.run({ task: "diez once doce" })).rejects.toThrow(/herdr_dispatch skills — "triage" no encontrada/);
		expect(fake.requests.filter((q) => q.method === "tab.create")).toHaveLength(2);
	});

	it("appendSystemPrompt y tiers en config → flags del hijo; el tier del param resuelve contra el mapa configurado", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "extensions-config"), { recursive: true });
		writeFileSync(CONFIG_PATH(agent), JSON.stringify({ appendSystemPrompt: "sé breve", contextFiles: true, tiers: { fast: { model: "zai/glm-5.3-flash", thinking: "minimal" } } }));
		const r = rig(fake, agent);
		await r.run({ task: "uno dos tres", tier: "fast" });
		await r.run({ task: "cuatro cinco seis", tier: "fast", thinking: "high" });
		expect(startArgs(fake)).toEqual([
			["--no-skills", "--no-extensions", "--append-system-prompt", "sé breve", "--model", "zai/glm-5.3-flash", "--thinking", "minimal"],
			["--no-skills", "--no-extensions", "--append-system-prompt", "sé breve", "--model", "zai/glm-5.3-flash", "--thinking", "high"],
		]);
	});

	it("kind en config ≠ pi sin flags en el param → despacha ese kind sin argv; los avisos del fichero viajan en el resultado", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "extensions-config"), { recursive: true });
		writeFileSync(CONFIG_PATH(agent), JSON.stringify({ kind: "claude", backend: "auto" }));
		const r = rig(fake, agent);
		const result = await r.run({ task: "uno dos tres" });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ kind: "claude", args: [] });
		expect(result.configWarnings).toEqual(["backend: clave desconocida — se ignora"]);
	});

	it("kind en config ≠ pi CON flags de pi en el config → despacha ese kind sin argv y avisa de las keys ignoradas y la causa (un fichero roto nunca rompe un despacho; no se resuelven)", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "extensions-config"), { recursive: true });
		writeFileSync(CONFIG_PATH(agent), JSON.stringify({ kind: "claude", skills: ["no-existe"], contextFiles: true, appendSystemPrompt: "x" }));
		const r = rig(fake, agent);
		const result = await r.run({ task: "uno dos tres" });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ kind: "claude", args: [] });
		expect(result.configWarnings).toEqual(['skills/contextFiles/appendSystemPrompt del config ignoradas: solo aplican a kind "pi" y el config fija kind "claude"']);
	});

	it("legacy pi-dispatch.json → migrado en el primer despacho: valores aplicados, backend/board/flags dagr descartados, herdr-tools.json escrito, avisos en el resultado", async () => {
		fake = await startFakeHerdr();
		const agent = agentHome();
		mkdirSync(join(agent.agentDir, "extensions-config"), { recursive: true });
		writeFileSync(join(agent.agentDir, "extensions-config", "pi-dispatch.json"), JSON.stringify({ defaults: { topology: "workspace", backend: "auto", board: "off", tiers: { fast: { thinking: "off" } } }, herdr_dagr: true }));
		const r = rig(fake, agent);
		const result = await r.run({ task: "uno dos tres", tier: "fast" });
		expect(fake.requests.some((q) => q.method === "workspace.create")).toBe(true);
		expect(startArgs(fake)).toEqual([["--no-skills", "--no-extensions", "--no-context-files", "--thinking", "off"]]);
		expect(JSON.parse(readFileSync(CONFIG_PATH(agent), "utf8"))).toEqual({ topology: "workspace", tiers: { fast: { thinking: "off" } } });
		expect(result.configWarnings).toEqual([
			"backend: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			"board: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			"herdr_dagr: clave fuera de la spec — descartada al migrar pi-dispatch.json",
			`config legacy pi-dispatch.json migrada a ${CONFIG_PATH(agent)} (el legacy queda como pi-dispatch.json.migrada)`,
		]);
		expect(existsSync(join(agent.agentDir, "extensions-config", "pi-dispatch.json"))).toBe(false); // never read again…
		expect(existsSync(join(agent.agentDir, "extensions-config", "pi-dispatch.json.migrada"))).toBe(true); // …but kept
		const second = await r.run({ task: "cuatro cinco seis" });
		expect(second.configWarnings).toEqual([]); // so no perpetual notice
	});
});
