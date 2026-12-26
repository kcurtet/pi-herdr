import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { closeDispatches } from "../src/intents/close.ts";
import { dispatch, planDispatch } from "../src/intents/dispatch.ts";
import { slugify, withSuffix } from "../src/intents/names.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { worktreeEnv } from "./worktree-env.ts";

let fake: FakeHerdr | undefined;
/** Every feed a rig created: stopped after the test so no socket outlives it. */
const feeds: InvalidationFeed[] = [];
/** Every temporary pi agent dir (one per rig): removed after the test. */
const tmpDirs: string[] = [];
afterEach(async () => {
	for (const feed of feeds.splice(0)) feed.stop();
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

interface Rig {
	client: HerdrClient;
	registry: DispatchRegistry;
	notes: LifecycleNotification[];
	/** Env the dispatch intent receives; `env.HERDR_SOCKET_PATH` is set per test. */
	env: Record<string, string | undefined>;
	run(args: Record<string, unknown>): ReturnType<typeof dispatch>;
	plan(args: Record<string, unknown>): ReturnType<typeof planDispatch>;
	close(args: { targets?: string[] }): Promise<string>;
	until(count: number): Promise<void>;
	/** Lets the debounced signal become a snapshot read, then awaits that read: no fixed sleep. */
	settled(): Promise<void>;
	feed: InvalidationFeed;
	lifecycle: DispatchLifecycle;
}

/** A temporary pi agent dir per rig: no config, no state integration, and this extension's entry pointing nowhere. */
function tmpAgentDir(): { agentDir: string; selfExtension: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr-dispatch-"));
	tmpDirs.push(base);
	return { agentDir: join(base, "agent"), selfExtension: join(base, "nowhere", "index.ts") };
}

function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}, opts: { paneReadyWaitMs?: number; promptWaitMs?: number; readyWaitMs?: number; paneReadyRetryMs?: number; promptRetryMs?: number; readyPollMs?: number } = {}): Rig {
	const { paneReadyWaitMs, promptWaitMs, readyWaitMs, paneReadyRetryMs, promptRetryMs, readyPollMs } = opts;
	const herdrOverrides = env;
	const herdrEnv = { ...IN_HERDR, ...herdrOverrides, HERDR_SOCKET_PATH: server.socketPath };
	const pi = tmpAgentDir();
	const client = createClient({ env: herdrEnv });
	const worktree = worktreeEnv(client);
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), settleLines: 20, onWatchedChanged: () => feed.refresh() });
	/** The last snapshot re-read the feed asked for (and everything it triggered), awaited by `settled()`. */
	let pending: Promise<void> | undefined;
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		onInvalidate: () => {
			pending = lifecycle.invalidate();
			return pending;
		},
		debounceMs: 10,
		reconnectDelaysMs: [5, 5, 5],
	});
	feeds.push(feed);
	return {
		client,
		registry,
		notes,
		env: herdrEnv,
		run: (args) => dispatch(client, args, { env: herdrEnv, cwd: "/tmp", registry, lifecycle, feed, ...pi, ...worktree, paneReadyWaitMs, promptWaitMs, readyWaitMs, paneReadyRetryMs, promptRetryMs, readyPollMs }),
		plan: (args) => planDispatch(args, { env: herdrEnv, cwd: "/tmp", registry, lifecycle, feed, ...pi, ...worktree }),
		close: (args) => closeDispatches({ client, lifecycle, registry }, args),
		async until(count) {
			const deadline = Date.now() + 2000;
			while (notes.length < count) {
				if (Date.now() > deadline) throw new Error(`timeout: ${notes.length}/${count}`);
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		feed,
		lifecycle,
		/** Lets the debounced signal become a snapshot read, then awaits that read: no fixed sleep. */
		async settled() {
			await new Promise((r) => setTimeout(r, 15)); // debounceMs is 10
			while (pending) {
				const current = pending;
				pending = undefined;
				await current;
			}
		},
	};
}

const creationCalls = (server: FakeHerdr) => server.requests.filter((r) => /create|split|start|prompt/.test(r.method)).map((r) => r.method);

describe("herdr_dispatch: tracer bullet (tab)", () => {
	it("tab.create → agent.start → agent.prompt, registered and watched; working → done → tab closed + settled notification with the clean output", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "responde solo OK" });
		expect(result).toMatchObject({ agent: "responde-solo", taskId: "hd-1", keepOpen: false, initialBlocked: false, workspaceId: "w1" });
		expect(result.text).toBe(`Despachado responde-solo en ${result.paneId} (task hd-1 · tab ${result.tabId}). Recibirás el resultado como evento; sigue con tu trabajo.`);
		expect(fake.requests.slice(0, 7).map((q) => q.method)).toEqual([
			"ping",
			"session.snapshot", // name collision check
			"tab.create",
			"agent.start",
			"agent.get", // readiness (interactive_ready: true at once in the default fake)
			"agent.prompt",
			"events.subscribe", // the feed re-arms after a successful tool call, now with this pane's status
		]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "responde-solo", workspace_id: "w1", focus: false });
		expect(fake.requests[3]?.params).toEqual({ name: "responde-solo", kind: "pi", pane_id: result.paneId, args: ["--no-skills", "--no-extensions", "--no-context-files"], timeout_ms: 60_000 });
		expect(fake.requests[4]?.params).toEqual({ target: "responde-solo" });
		expect(fake.requests[5]?.params).toEqual({ target: "responde-solo", text: "responde solo OK" }); // interactive_ready: true → no wait
		expect(r.registry.get("responde-solo")).toMatchObject({ status: "live", topology: "tab", targetId: result.tabId, paneId: result.paneId, title: "responde solo OK" });
		await r.settled();
		expect(fake.subscriptions[0]).toEqual(expect.arrayContaining([{ type: "pane.agent_status_changed", pane_id: result.paneId }]));

		fake.setStatus(result.paneId, "working");
		await r.settled();
		fake.setStatus(result.paneId, "done");
		await r.until(1);
		expect(r.notes[0]?.content).toBe("[responde-solo] settled (done)\n\nOK");
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: result.tabId }]);
		expect(r.registry.get("responde-solo")?.status).toBe("closed");
	});
});

describe("herdr_dispatch: topologies", () => {
	it("topology pane → pane.split right of THIS session's pane (HERDR_PANE_ID)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: "w1:p2" });
		const result = await r.run({ task: "pane test", topology: "pane" });
		expect(fake.requests[2]).toEqual({ id: expect.any(String), method: "pane.split", params: { direction: "right", cwd: "/tmp", target_pane_id: "w1:p2", focus: false } });
		expect(result).toMatchObject({ agent: "pane-test", tabId: "w1:t1", workspaceId: "w1" });
		expect(r.registry.get("pane-test")).toMatchObject({ topology: "pane", targetId: result.paneId });
		fake.setStatus(result.paneId, "working");
		await r.settled();
		fake.setStatus(result.paneId, "done");
		await r.until(1);
		expect(fake.requests.filter((q) => q.method === "pane.close").map((q) => q.params)).toEqual([{ pane_id: result.paneId }]);
	});

	it("topology workspace → workspace.create with label = name; the whole workspace closes on settle", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "ws test", topology: "workspace", name: "t-ws" });
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "t-ws", focus: false });
		expect(result).toMatchObject({ agent: "t-ws", workspaceId: "w3", tabId: "w3:t1", paneId: "w3:p1" });
		fake.setStatus(result.paneId, "working");
		await r.settled();
		fake.setStatus(result.paneId, "done");
		await r.until(1);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: "w3" }]);
	});

	it("keepOpen: true → the note in the response, nothing closed on settle, herdr_close closes it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "keep test", keepOpen: true });
		expect(result.text).toBe(
			`Despachado keep-test en ${result.paneId} (task hd-1 · tab ${result.tabId} · keepOpen). Recibirás el resultado como evento; sigue con tu trabajo. keepOpen: el pane queda abierto tras cada settle; ciérralo con herdr_close.`,
		);
		await r.settled();
		fake.setStatus(result.paneId, "working");
		await r.settled();
		fake.setStatus(result.paneId, "done");
		await r.until(1);
		expect(fake.requests.some((q) => q.method === "tab.close")).toBe(false);
		expect(r.registry.get("keep-test")?.status).toBe("live");
		expect(await r.close({ targets: ["keep-test"] })).toBe(`keep-test cerrado (tab ${result.tabId})`);
		expect(await r.close({ targets: ["keep-test", "nobody"] })).toBe("keep-test ya estaba cerrado\nnobody no es un despacho de esta sesión (vivos: ninguno)");
	});
});

describe("herdr_dispatch: validations before any effect", () => {
	const cases: [string, Record<string, unknown>, RegExp][] = [
		["sin task ni taskRef", {}, /herdr-tools: herdr_dispatch task — hace falta `task` \(texto del encargo\) o `taskRef` \(path al fichero del encargo\)/],
		["taskRef ilegible", { taskRef: "/nonexistent/task.md" }, /herdr-tools: herdr_dispatch taskRef — ilegible \(\/nonexistent\/task\.md\): ENOENT/],
		["taskRef vacío", { taskRef: "EMPTY.md" }, /herdr-tools: herdr_dispatch taskRef — vacío \(.*EMPTY\.md\) — el encargo no puede quedar vacío/],
		["nombre inválido", { task: "x y z", name: "Bad Name" }, /herdr-tools: herdr_dispatch name "Bad Name" — inválido \(debe de cumplir \^\[a-z\]\[a-z0-9_-\]\{0,31\}\$/],
		["kind ≠ pi con flags de pi", { task: "x y z", kind: "claude", skills: true }, /herdr-tools: herdr_dispatch skills — solo aplican a kind "pi" \(pedido: "claude"\): son flags de la CLI de pi\. Quita esos params o usa kind pi/],
		["kind ≠ pi con varios flags", { task: "x y z", kind: "codex", model: "a/b", thinking: "high" }, /herdr-tools: herdr_dispatch model\/thinking — solo aplican a kind "pi"/],
		["worktree:true fuera de un repo git (#38)", { task: "x y z", worktree: true }, /herdr-tools: herdr_dispatch worktree "\/tmp" — no está en un repo git \(worktree:true lo requiere\): fatal: /],
		["kind no textual", { task: "x y z", kind: 3 }, /herdr-tools: herdr_dispatch kind — debe ser un nombre de agente \(recibido 3\)/],
		["topology inválida", { task: "x y z", topology: "window" }, /herdr-tools: herdr_dispatch topology "window" — debe ser uno de tab\|pane\|workspace/],
		["cwd inexistente", { task: "x y z", cwd: "/nonexistent/dir" }, /herdr-tools: herdr_dispatch cwd — \/nonexistent\/dir no es un directorio existente/],
		["keepOpen no booleano", { task: "x y z", keepOpen: "yes" }, /herdr-tools: herdr_dispatch keepOpen — debe ser true o false \(recibido "yes"\)/],
		["topology tab sin HERDR_WORKSPACE_ID", { task: "x y z" }, /herdr-tools: herdr_dispatch topology tab — HERDR_WORKSPACE_ID ausente/],
		["topology pane sin HERDR_PANE_ID", { task: "x y z", topology: "pane" }, /herdr-tools: herdr_dispatch topology pane — HERDR_PANE_ID ausente/],
	];

	// The two taskRef cases read files relative to the orchestrator's cwd (/tmp here).
	writeFileSync(join(tmpdir(), "EMPTY.md"), "  \n");
	rmSync(join(tmpdir(), "nonexistent"), { recursive: true, force: true });

	for (const [name, args, error] of cases) {
		it(`${name} → error claro y NADA creado`, async () => {
			fake = await startFakeHerdr();
			const env = name.includes("HERDR_") ? { HERDR_WORKSPACE_ID: undefined, HERDR_PANE_ID: undefined } : {};
			const r = rig(fake, env);
			await expect(r.run(args)).rejects.toThrow(error);
			expect(creationCalls(fake)).toEqual([]);
			expect(fake.requests.map((q) => q.method)).not.toContain("session.snapshot");
		});
	}

	it("taskRef: the file is the task, `task` is appended as «notas de esta vez»; `~` expands", async () => {
		const dir = mkdtempSync(join(tmpdir(), "taskref-"));
		writeFileSync(join(dir, "encargo.md"), "## Encargo: prueba\n\n★ Objetivo — responde OK.\n");
		fake = await startFakeHerdr();
		const r = rig(fake, { HOME: dir });
		const result = await r.run({ taskRef: "~/encargo.md", task: "notas de hoy" });
		expect(fake.requests[5]?.params).toEqual({
			target: "encargo-prueba-objetivo",
			text: "## Encargo: prueba\n\n★ Objetivo — responde OK.\n\n## Notas de esta vez\nnotas de hoy",
		});
		expect(result.agent).toBe("encargo-prueba-objetivo");
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("herdr_dispatch: names", () => {
	it("slug: 3 primeras palabras ≥3 chars sin stopwords, máx 32, prefijo t- si arranca por dígito", () => {
		expect(slugify("Revisa el login con cuidado y arregla")).toBe("revisa-login-cuidado");
		expect(slugify("the login flow for the app")).toBe("login-flow-app");
		expect(slugify("Añadir Ñandú")).toBe("anadir-nandu");
		expect(slugify("321 cosas")).toBe("t-321-cosas");
		expect(slugify("3 cosas")).toBe("cosas"); // a 1-char digit is not a word
		expect(slugify("un ý")).toBe("");
		expect(slugify("a".repeat(40))).toBe("a".repeat(32)); // máx 32
		expect(withSuffix("abcdefghij", "-99")).toBe("abcdefghij-99");
		expect(withSuffix("x".repeat(32), "-2")).toBe("x".repeat(30) + "-2");
	});

	it("slug por defecto que colisiona con un vivo → sufijo -2 (hasta -99)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// sample snapshot has `beta` live
		const a = await r.run({ task: "beta" });
		expect(a.agent).toBe("beta-2");
		const b = await r.run({ task: "beta" });
		expect(b.agent).toBe("beta-3"); // beta-2 is this session's own live dispatch
	});

	it("slug agotado hasta -99 → error con sugerencia de name explícito, sin crear nada", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		for (let i = 2; i <= 99; i++) await r.run({ task: "gamma", name: `gamma-${i}` });
		await r.run({ task: "gamma", name: "gamma" });
		await expect(r.run({ task: "gamma" })).rejects.toThrow(/herdr-tools: herdr_dispatch name "gamma" — sin nombre libre tras 98 colisiones; pasa un `name` explícito/);
	});

	it("nombre explícito colisionado → error con sugerencia -2, sin crear nada", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ task: "x y z", name: "beta" })).rejects.toThrow(/herdr-tools: herdr_dispatch name "beta" — ya existe un agente vivo con ese nombre; prueba "beta-2"/);
		expect(creationCalls(fake)).toEqual([]);
	});

	it("dos dispatch concurrentes con el MISMO nombre explícito → el segundo falla limpio, sin crear nada (nombre reservado al validar)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const results = await Promise.allSettled([r.run({ task: "uno dos tres", name: "dup" }), r.run({ task: "cuatro cinco seis", name: "dup" })]);
		expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
		const failed = results.find((x) => x.status === "rejected");
		expect(failed?.reason instanceof Error ? failed.reason.message : String(failed?.reason)).toMatch(/^herdr-tools: herdr_dispatch name "dup" — ya existe un agente vivo con ese nombre; prueba "dup-2"$/);
		expect(fake.requests.filter((q) => q.method === "tab.create")).toHaveLength(1);
		expect(fake.requests.filter((q) => q.method === "agent.start")).toHaveLength(1);
		expect(r.registry.live().map((x) => x.agent)).toEqual(["dup"]);
	});

	it("dos dispatch concurrentes con el mismo slug → el segundo toma -2 (reserva al validar, antes de crear nada)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const [a, b] = await Promise.all([r.run({ task: "uno dos tres" }), r.run({ task: "uno dos tres" })]);
		expect(new Set([a.agent, b.agent])).toEqual(new Set(["uno-dos-tres", "uno-dos-tres-2"]));
	});

	it("task sin palabras útiles → fallback task-hd-<n>", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "un ý" });
		expect(result.agent).toBe("task-hd-1");
	});

	it("dos dispatch concurrentes → task ids distintos (reserva síncrona)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const [a, b, c] = await Promise.all([r.run({ task: "uno dos tres" }), r.run({ task: "cuatro cinco seis" }), r.run({ task: "siete ocho nueve" })]);
		expect(new Set([a.taskId, b.taskId, c.taskId])).toEqual(new Set(["hd-1", "hd-2", "hd-3"]));
	});
});

describe("herdr_dispatch: rollback", () => {
	it("agent.start falla → la tab se cierra y el error reporta el fallo y el rollback", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pane is not at a shell prompt" });
		const r = rig(fake);
		await expect(r.run({ task: "x y z" })).rejects.toThrow(
			/^herdr-tools: herdr_dispatch rollback \(tab w1:t2\) — herdr agent\.start: agent_start_failed — pane is not at a shell prompt; tab w1:t2 cerrado$/,
		);
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: "w1:t2" }]);
		expect(r.registry.live()).toEqual([]);
	});

	it("agent.start → agent_pane_busy (shell aún no listo) → reintenta y despacha; el agotamiento hace rollback", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.start", { code: "agent_pane_busy", message: "agent target pane w1:p3 is not an available shell" });
		const r = rig(fake);
		const result = await r.run({ task: "uno dos tres" });
		expect(result.agent).toBe("uno-dos-tres");
		expect(fake.requests.filter((q) => q.method === "agent.start")).toHaveLength(2);
		expect(r.registry.get("uno-dos-tres")?.status).toBe("live");
		// exhausted: every attempt busy → rollback (short wait for the test)
		// retry cadence shortened too: the wait is the real clock, the sleeps are not 250 ms each
		const again = rig(fake, {}, { paneReadyWaitMs: 300, paneReadyRetryMs: 20 });
		fake.on("agent.start", () => ({ error: { code: "agent_pane_busy", message: "busy" } }));
		const started = Date.now();
		await expect(again.run({ task: "a b c" })).rejects.toThrow(/herdr agent\.start: agent_pane_busy — busy; tab w1:t3 cerrado$/);
		expect(Date.now() - started).toBeGreaterThanOrEqual(300 - 20);
		expect(fake.requests.filter((q) => q.method === "tab.close")).toHaveLength(1);
	});

	it("agent.start launch_pending (live socket) → readiness by polling agent.get; NO prompt before interactive_ready", async () => {
		fake = await startFakeHerdr();
		fake.holdLaunch({ readyAfterMs: 60 });
		const r = rig(fake, {}, { readyPollMs: 20, readyWaitMs: 2_000 });
		const result = await r.run({ task: "uno dos tres" });
		const methods = fake.requests.map((q) => q.method);
		const firstPrompt = methods.indexOf("agent.prompt");
		const beforePrompt = methods.slice(methods.indexOf("agent.start"), firstPrompt + 1);
		expect(beforePrompt[0]).toBe("agent.start");
		expect(beforePrompt.at(-1)).toBe("agent.prompt");
		expect(beforePrompt.slice(1, -1).length).toBeGreaterThanOrEqual(2); // pending → ready (≥350 ms at a 250 ms poll)
		expect(beforePrompt.slice(1, -1).every((m) => m === "agent.get")).toBe(true); // nothing else, and no prompt, before readiness
		expect(new Set(fake.requests.filter((q) => q.method === "agent.get").map((q) => q.params.target))).toEqual(new Set(["uno-dos-tres"]));
		expect(methods).not.toContain("agent.wait"); // never the readiness gate
		expect(result.initialBlocked).toBe(false);
		expect(r.registry.get("uno-dos-tres")?.status).toBe("live");
	});

	it("readiness timeout → startup failure: rollback (tab.close) + error naming agent.get and agent.explain; zero prompts", async () => {
		fake = await startFakeHerdr();
		fake.holdLaunch(); // never clears launch_pending
		const r = rig(fake, {}, { readyWaitMs: 120, readyPollMs: 20 });
		await expect(r.run({ task: "uno dos tres" })).rejects.toThrow(
			/^herdr-tools: herdr_dispatch rollback \(tab w1:t2\) — herdr_dispatch agent\.start — uno-dos-tres no quedó interactivo en 120 ms — agent\.get: agent_status=unknown launch_pending=true interactive_ready=false; agent\.explain: \{"type":"agent_explain".*"launch_pending":true.*\}; tab w1:t2 cerrado$/,
		);
		expect(fake.requests.some((q) => q.method === "agent.prompt")).toBe(false);
		expect(fake.requests.filter((q) => q.method === "agent.explain").map((q) => q.params)).toEqual([{ target: "uno-dos-tres" }]);
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: "w1:t2" }]);
		expect(r.registry.live()).toEqual([]);
	});

	it("launch_pending + status blocked → NOT ready (a pending launch is not blocked for real): keeps polling until the deadline, zero prompts, rollback", async () => {
		fake = await startFakeHerdr();
		fake.holdLaunch(); // never clears launch_pending
		fake.on("agent.get", (req) => ({ result: { type: "agent_info", agent: { pane_id: "w1:p3", name: req.params.target, agent: "pi", agent_status: "blocked", launch_pending: true, interactive_ready: false } } }));
		const r = rig(fake, {}, { readyWaitMs: 120, readyPollMs: 20 });
		await expect(r.run({ task: "uno dos tres" })).rejects.toThrow(
			/^herdr-tools: herdr_dispatch rollback \(tab w1:t2\) — herdr_dispatch agent\.start — uno-dos-tres no quedó interactivo en 120 ms — agent\.get: agent_status=blocked launch_pending=true interactive_ready=false; agent\.explain:/,
		);
		expect(fake.requests.some((q) => q.method === "agent.prompt")).toBe(false);
		expect(fake.requests.filter((q) => q.method === "agent.get").length).toBeGreaterThanOrEqual(2);
		expect(r.registry.live()).toEqual([]);
	});

	it("agent.prompt → agent_not_ready (pi aún arrancando) → reintenta hasta que el agente está listo; agotado → rollback", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.prompt", { code: "agent_not_ready", message: "agent x is not an active named agent" });
		const r = rig(fake);
		const result = await r.run({ task: "uno dos tres" });
		expect(result.agent).toBe("uno-dos-tres");
		expect(fake.requests.filter((q) => q.method === "agent.prompt")).toHaveLength(2);
		const again = rig(fake, {}, { promptWaitMs: 400, promptRetryMs: 20 });
		fake.on("agent.prompt", () => ({ error: { code: "agent_not_ready", message: "not ready" } }));
		await expect(again.run({ task: "a b c" })).rejects.toThrow(/herdr agent\.prompt: agent_not_ready — not ready; tab w1:t3 cerrado$/);
		expect(fake.requests.filter((q) => q.method === "tab.close")).toHaveLength(1);
	});

	it("agent.prompt falla → rollback; si el close TAMBIÉN falla, el error menciona ambos y el despacho queda registrado como vivo (herdr_close lo cierra)", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.prompt", { code: "prompt_failed", message: "could not type" });
		fake.failOnce("pane.close", { code: "internal_error", message: "boom" });
		const r = rig(fake);
		await expect(r.run({ task: "x y z", topology: "pane" })).rejects.toThrow(
			/^herdr-tools: herdr_dispatch rollback \(pane w1:p3\) — herdr agent\.prompt: prompt_failed — could not type; y el close de pane w1:p3 TAMBIÉN falló: herdr pane\.close: internal_error — boom — el despacho queda registrado como vivo: ciérralo con herdr_close$/,
		);
		expect(r.registry.live().map((x) => [x.agent, x.topology, x.targetId, x.taskId])).toEqual([["task-hd-1", "pane", "w1:p3", "hd-1"]]);
		// the retry through herdr_close works, and the record is closed then
		expect(await r.close({ targets: ["task-hd-1"] })).toBe("task-hd-1 cerrado (pane w1:p3)");
		expect(fake.requests.filter((q) => q.method === "pane.close")).toHaveLength(2);
		expect(r.registry.get("task-hd-1")?.status).toBe("closed");
	});

	it("a live record left by a failed rollback: its pane closed by hand → `gone`, record closed, no close call; herdr_close/shutdown no longer name it", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.prompt", { code: "prompt_failed", message: "could not type" });
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		const r = rig(fake);
		await expect(r.run({ task: "uno dos tres" })).rejects.toThrow(/TAMBIÉN falló/);
		expect(r.registry.live().map((x) => x.agent)).toEqual(["uno-dos-tres"]);
		await r.feed.start();
		await r.settled(); // subscription_started → first read: the orphan's pane still exists, nothing happens
		expect(r.notes).toEqual([]);
		fake.removePane("w1:p3"); // closed by hand
		await r.until(1);
		expect(r.notes[0]).toMatchObject({ kind: "gone", agent: "uno-dos-tres" });
		expect(r.notes[0]?.content).toBe("[uno-dos-tres] gone — pane cerrado. El despacho queda cerrado.");
		await r.settled();
		expect(r.registry.get("uno-dos-tres")?.status).toBe("closed");
		expect(fake.requests.filter((q) => q.method === "tab.close")).toHaveLength(1); // only the failed rollback attempt
		expect(await r.close({ targets: ["uno-dos-tres"] })).toBe("uno-dos-tres ya estaba cerrado");
		expect(await r.lifecycle.closeAll()).toEqual([]);
	});

	it("a live record left by a failed rollback whose pane went bare (no agent) is NOT gone: herdr_close still closes it", async () => {
		fake = await startFakeHerdr();
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "nope" });
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		const r = rig(fake);
		await expect(r.run({ task: "uno dos tres" })).rejects.toThrow(/TAMBIÉN falló/);
		await r.feed.start();
		await r.settled();
		fake.removeAgent("w1:p3");
		await r.settled();
		expect(r.notes).toEqual([]);
		expect(r.registry.get("uno-dos-tres")?.status).toBe("live");
		expect(await r.close({ targets: ["uno-dos-tres"] })).toBe("uno-dos-tres cerrado (tab w1:t2)");
	});

	it("prompt inicial rechazado (agent_blocked) → aviso explícito, despacho registrado como vivo, nada cerrado", async () => {
		fake = await startFakeHerdr();
		fake.on("agent.prompt", () => ({ error: { code: "agent_blocked", message: "agent t-uno is blocked (waiting for approval or input); prompt not sent" } }));
		fake.on("agent.get", (req) => ({ result: { type: "agent_info", agent: { pane_id: "w1:p3", name: req.params.target, agent: "pi", agent_status: "blocked" } } }));
		const r = rig(fake);
		const result = await r.run({ task: "uno dos tres" });
		expect(result.initialBlocked).toBe(true);
		expect(result.text).toBe(
			`Despachado uno-dos-tres en w1:p3 (task hd-1 · tab w1:t2). ATENCIÓN: el prompt inicial fue rechazado con agent_blocked — el agente espera aprobación o input en su pane; decídelo ahí. Recibirás sus eventos igualmente.`,
		);
		expect(r.registry.get("uno-dos-tres")?.status).toBe("live");
		expect(fake.requests.some((q) => q.method === "tab.close")).toBe(false);
		expect(r.notes.map((n) => n.kind)).toEqual(["blocked"]); // la notificación blocked ya se emitió
	});
});

describe("planDispatch (pure) and herdr_close", () => {
	it("plan: defaults (tab, pi, keepOpen false, cwd = orchestrator)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(r.plan({ task: "hola mundo" })).toEqual({
			task: "hola mundo",
			title: "hola mundo",
			name: undefined,
			cwd: "/tmp",
			topology: "tab",
			topologyGiven: false,
			kind: "pi",
			keepOpen: false,
			worktree: false,
			setup: { kind: "none" },
			piArgs: ["--no-skills", "--no-extensions", "--no-context-files"],
			ignoredConfigFlags: [],
			carriesSelf: false, // this rig's entry file points nowhere: nothing is injected
		});
		expect(r.plan({ task: "hola mundo", name: " ok-name " })?.name).toBe("ok-name");
	});

	it("herdr_close sin targets → error; por pane_id resuelve al agente", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.close({})).rejects.toThrow(/herdr-tools: herdr_close targets — vacío/);
		const result = await r.run({ task: "close test", keepOpen: true });
		expect(await r.close({ targets: [result.paneId] })).toBe(`close-test cerrado (tab ${result.tabId})`);
	});
});
