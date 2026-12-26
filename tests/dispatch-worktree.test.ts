/**
 * `herdr_dispatch` with `worktree: true` (#38, spec §4.2/§5.2/§5.3): the native worktree
 * of herdr, the setup in its root pane BEFORE the agent, the record, the response, the
 * validations before any effect and the rollbacks. Real temporary repositories; the fake
 * herdr runs git on disk for the worktree (like the live server) and scripts the setup.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { dispatch } from "../src/intents/dispatch.ts";
import { gitRunner } from "../src/lifecycle/git.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { createSetupRunner } from "../src/lifecycle/setup.ts";
import { cleanupWorktree } from "../src/lifecycle/worktree.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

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

/** `<base>/repo` (one commit, the given files) — the worktree goes to `<base>/.hd-worktrees/<name>`, removed with the base. */
function tmpRepo(files: string[] = []): { repo: string; base: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr-wt-dispatch-"));
	tmpDirs.push(base);
	const repo = join(base, "repo");
	mkdirSync(repo);
	for (const f of files) writeFileSync(join(repo, f), "");
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	execFileSync("git", ["add", "-A"], { cwd: repo });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init", "--allow-empty"], { cwd: repo });
	return { repo, base };
}

/** A clock the test moves by hand: the setup runner's queue wait and durations come from here, never from sleeps. */
function clock(start = 100_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

interface Rig {
	client: HerdrClient;
	registry: DispatchRegistry;
	notes: LifecycleNotification[];
	run(args: Record<string, unknown>): ReturnType<typeof dispatch>;
	until(count: number): Promise<void>;
	/** Lets the debounced signal become a snapshot read, then awaits that read. */
	settled(): Promise<void>;
	lifecycle: DispatchLifecycle;
	clock: ReturnType<typeof clock>;
}

function rig(server: FakeHerdr, opts: { agentDir?: string; clock?: ReturnType<typeof clock>; /** Called as a dispatch's setup is handed to the runner — synchronously before it joins the queue. */ onSetupRun?: () => void } = {}): Rig {
	const env = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const lifecycle = createLifecycle({
		client,
		registry,
		emit: (n) => notes.push(n),
		settleLines: 20,
		onWatchedChanged: () => feed.refresh(),
		cleanupWorktree: (record) => cleanupWorktree({ client, git: gitRunner }, record),
	});
	/** The last snapshot re-read the feed asked for (and everything it triggered), awaited by `settled()`. */
	let pending: Promise<void> | undefined;
	let invalidations = 0;
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		onInvalidate: () => {
			invalidations++;
			pending = lifecycle.invalidate();
			return pending;
		},
		debounceMs: 10,
		reconnectDelaysMs: [5, 5, 5],
	});
	feeds.push(feed);
	const time = opts.clock ?? clock();
	const runner = createSetupRunner({ client, now: time.now });
	const base = mkdtempSync(join(tmpdir(), "herdr-wt-dispatch-agent-"));
	tmpDirs.push(base);
	const dispatchEnv = {
		env,
		cwd: "/tmp",
		registry,
		lifecycle,
		feed,
		agentDir: opts.agentDir ?? join(base, "agent"),
		selfExtension: join(base, "nowhere", "index.ts"),
		git: gitRunner,
		setup: {
			run: (setupOpts: Parameters<typeof runner.run>[0]) => {
				opts.onSetupRun?.();
				return runner.run(setupOpts);
			},
		},
		cleanup: (record: Parameters<typeof cleanupWorktree>[1]) => cleanupWorktree({ client, git: gitRunner }, record),
	};
	return {
		client,
		registry,
		notes,
		lifecycle,
		clock: time,
		run: (args) => dispatch(client, { ...args, cwd: typeof args.cwd === "string" ? args.cwd : "/tmp" }, dispatchEnv),
		async until(count) {
			const deadline = Date.now() + 2000;
			while (notes.length < count) {
				if (Date.now() > deadline) throw new Error(`timeout: ${notes.length}/${count}`);
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		/** The debounced signal becomes a snapshot read (counted, not slept for), then that read and everything it triggered are awaited. */
		async settled() {
			const seen = invalidations;
			await waitUntil(() => invalidations > seen, "the feed's invalidation");
			while (pending) {
				const current = pending;
				pending = undefined;
				await current;
			}
		},
	};
}

const methods = (server: FakeHerdr) => server.requests.map((r) => r.method);

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
async function waitUntil(check: () => boolean, what = "condition"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}
const of = (server: FakeHerdr, method: string) => server.requests.filter((r) => r.method === method).map((r) => r.params);

describe("herdr_dispatch con worktree: tracer bullet", () => {
	it("worktree.create → (sin setup) → agent.start en el root_pane → agent.prompt; record con worktree; respuesta §5.2", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo();
		const r = rig(fake);
		const result = await r.run({ task: "responde solo OK", cwd: repo, worktree: true, setupCommand: "none", topology: "pane" });
		const dir = join(base, ".hd-worktrees", "responde-solo");
		expect(methods(fake).slice(0, 7)).toEqual(["ping", "session.snapshot", "worktree.create", "agent.start", "agent.get", "agent.prompt", "events.subscribe"]);
		expect(of(fake, "worktree.create")).toEqual([{ cwd: repo, branch: "hd/responde-solo", path: dir, label: "responde-solo", focus: false }]);
		expect(of(fake, "agent.start")[0]).toMatchObject({ name: "responde-solo", pane_id: result.paneId });
		expect(result).toMatchObject({ agent: "responde-solo", taskId: "hd-1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3" });
		expect(existsSync(join(dir, ".git"))).toBe(true);
		expect(r.registry.get("responde-solo")).toMatchObject({
			status: "live",
			topology: "workspace",
			targetId: "w3",
			workspaceId: "w3",
			cwd: dir,
			worktree: { repo, dir, branch: "hd/responde-solo" },
		});
		expect(r.registry.get("responde-solo")).not.toHaveProperty("setupCommand");
		expect(result.text).toBe(
			`Despachado responde-solo en w3:p1 (task hd-1 · worktree ${dir}). responde-solo vive en el workspace w3 (worktree ${dir}, rama hd/responde-solo; la topology "pane" pedida se ignora con worktree). Sin setup (setupCommand "none"). Recibirás el resultado como evento; sigue con tu trabajo.`,
		);
		// settle → the lifecycle cleans the worktree up (conservative) and the workspace is gone
		fake.setStatus(result.paneId, "working");
		await r.settled();
		fake.setStatus(result.paneId, "done");
		await r.until(1);
		expect(existsSync(dir)).toBe(false);
		expect(execFileSync("git", ["branch", "--list", "--format=%(refname:short)", "hd/responde-solo"], { cwd: repo, encoding: "utf8" }).trim()).toBe("");
		expect(r.notes[0]?.content).toBe(`[responde-solo] settled (done)\n\nOK\n\nworktree ${dir} y rama hd/responde-solo eliminados`);
	});
});

describe("herdr_dispatch con worktree: setup", () => {
	it("setupCommand omitido en un repo con package-lock.json → npm ci detectado, corre en el root_pane ANTES del agente; nota con comando y duración; record con setupCommand", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const time = clock();
		const r = rig(fake, { clock: time });
		fake.scriptSetup("w3:p1", "OK", "added 3 packages");
		// the clock moves 300 ms per herdr call: the setup (send_text, enter, wait) takes ~900 ms
		const result = await r.run({ task: "uno dos tres", cwd: repo, worktree: true });
		const m = methods(fake);
		expect(m.indexOf("worktree.create")).toBeLessThan(m.indexOf("pane.send_text"));
		expect(m.indexOf("pane.wait_for_output")).toBeLessThan(m.indexOf("agent.start"));
		expect(of(fake, "pane.send_text")).toEqual([{ pane_id: "w3:p1", text: `npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL` }]);
		expect(r.registry.get("uno-dos-tres")?.setupCommand).toBe("npm ci");
		expect(result.text).toMatch(/Setup OK \(npm ci, 0 ms\)\. Recibirás el resultado como evento/);
		expect(result.text).toContain(`uno-dos-tres vive en el workspace w3 (worktree ${join(base, ".hd-worktrees", "uno-dos-tres")}, rama hd/uno-dos-tres).`);
	});

	it("dos despachos con worktree a la vez: sus setups van uno tras otro (el segundo no se teclea hasta que el primero acaba) y sin espera no hay nota", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "OK");
		fake.scriptSetup("w4:p1", "OK");
		const [a, b] = await Promise.all([r.run({ task: "uno dos tres", cwd: repo, worktree: true }), r.run({ task: "cuatro cinco seis", cwd: repo, worktree: true })]);
		const m = methods(fake);
		const waits = m.map((x, i) => (x === "pane.wait_for_output" ? i : -1)).filter((i) => i >= 0);
		const sends = m.map((x, i) => (x === "pane.send_text" ? i : -1)).filter((i) => i >= 0);
		expect(sends[0]).toBeLessThan(waits[0]!);
		expect(waits[0]).toBeLessThan(sends[1]!);
		expect(a.text).not.toMatch(/esperando otro setup/);
		expect(b.text).not.toMatch(/esperando otro setup/);
	});

	it("la nota de espera en cola aparece solo en el que esperó ≥ 1 s (reloj inyectado, sin sleeps): el setup del primero se retiene y el segundo espera en la cola", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = tmpRepo(["package-lock.json"]);
		const time = clock();
		fake.scriptSetup("w3:p1", "OK");
		fake.holdSetup("w3:p1"); // the first setup stays "running" until released
		fake.scriptSetup("w4:p1", "OK");
		const server: FakeHerdr = fake;
		let runs = 0;
		let secondQueued: () => void = () => {};
		const queued = new Promise<void>((resolve) => {
			secondQueued = resolve;
		});
		const r = rig(fake, {
			clock: time,
			onSetupRun: () => {
				if (++runs === 2) secondQueued();
			},
		});
		const first = r.run({ task: "uno dos tres", cwd: repo, worktree: true });
		await waitUntil(() => of(server, "pane.wait_for_output").length === 1);
		time.advance(2_000); // the first setup has been running for 2 s when the second arrives
		const second = r.run({ task: "cuatro cinco seis", cwd: repo, worktree: true });
		// the second setup is IN the queue behind the held one (not merely past worktree.create: it used to race the release)
		await queued;
		time.advance(3_000); // 3 s in the queue
		fake.releaseSetup("w3:p1");
		const [a, b] = await Promise.all([first, second]);
		expect(a.text).toMatch(/Setup OK \(npm ci, 5\.0 s\)\./);
		expect(a.text).not.toMatch(/esperando otro setup/);
		expect(b.text).toMatch(/Setup OK \(npm ci, 3\.0 s; 3\.0 s esperando otro setup\)\./);
	});

	it("un fallo de setup no afecta al despacho que esperaba detrás: el segundo arranca igual", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "FAIL", "npm error code E404");
		fake.scriptSetup("w4:p1", "OK");
		const server: FakeHerdr = fake;
		const results = await Promise.allSettled([r.run({ task: "uno dos tres", cwd: repo, worktree: true }), r.run({ task: "cuatro cinco seis", cwd: repo, worktree: true })]);
		expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
		const failed = results.find((x) => x.status === "rejected");
		expect(failed?.reason instanceof Error ? failed.reason.message : String(failed?.reason)).toMatch(
			new RegExp(`^herdr-tools: herdr_dispatch setup "npm ci" — falló en el panel w3:p1 \\(__HERDR_SETUP_FAIL__\\); worktree ${join(base, ".hd-worktrees", "uno-dos-tres").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} y rama hd/uno-dos-tres eliminados; salida del panel:\\n❯ npm ci && printf '__HERDR_SETUP_%s__\\\\n' OK || printf '__HERDR_SETUP_%s__\\\\n' FAIL\\nnpm error code E404\\n__HERDR_SETUP_FAIL__\\n❯$`),
		);
		expect(existsSync(join(base, ".hd-worktrees", "uno-dos-tres"))).toBe(false);
		expect(r.registry.get("cuatro-cinco-seis")?.status).toBe("live");
		expect(of(server, "worktree.remove")).toEqual([{ workspace_id: "w3" }]);
	});
});

describe("herdr_dispatch con worktree: validaciones antes de cualquier efecto", () => {
	const cases: [string, (ctx: { repo: string; base: string }) => Record<string, unknown>, RegExp][] = [
		["setupCommand sin worktree → error (no se ejecuta nada en el directorio real)", () => ({ task: "x y z", setupCommand: "npm ci" }), /herdr-tools: herdr_dispatch setupCommand "npm ci" — solo aplica con worktree:true/],
		["setupCommand vacío → error", ({ repo }) => ({ task: "x y z", cwd: repo, worktree: true, setupCommand: "  " }), /herdr-tools: herdr_dispatch setupCommand — vacío: usa "none"/],
		["auto sin lockfile conocido → error que sugiere none o literal", ({ repo }) => ({ task: "x y z", cwd: repo, worktree: true }), /herdr-tools: herdr_dispatch setupCommand "auto" — ningún lockfile conocido en .*: pasa setupCommand "none" o un comando literal$/],
		["cwd fuera de un repo git → error", () => ({ task: "x y z", cwd: "/tmp", worktree: true, setupCommand: "none" }), /herdr-tools: herdr_dispatch worktree "\/tmp" — no está en un repo git \(worktree:true lo requiere\): /],
		["el directorio del worktree ya existe → error temprano (despacho previo sin limpiar)", ({ repo, base }) => ({ task: "x y z", cwd: repo, worktree: true, setupCommand: "none", name: "ocupado" }), /^herdr-tools: herdr_dispatch worktree — el directorio .*\.hd-worktrees\/ocupado ya existe \(despacho previo sin limpiar\); borralo o usa otro name$/],
	];

	for (const [name, args, error] of cases) {
		it(`${name}`, async () => {
			fake = await startFakeHerdr({ worktreesOnDisk: true });
			const { repo, base } = tmpRepo();
			mkdirSync(join(base, ".hd-worktrees", "ocupado"), { recursive: true });
			const r = rig(fake);
			await expect(r.run(args({ repo, base }))).rejects.toThrow(error);
			expect(fake.requests.filter((q) => /worktree\.create|worktree\.remove|create|split|start|prompt|send_text|send_keys|wait_for_output/.test(q.method))).toEqual([]);
		});
	}

	it("el directorio del worktree ya existe → error temprano y el name NO queda reservado (un despacho posterior con ese name vale)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo();
		const left = join(base, ".hd-worktrees", "ocupado");
		mkdirSync(left, { recursive: true });
		const r = rig(fake);
		await expect(r.run({ task: "x y z", cwd: repo, worktree: true, setupCommand: "none", name: "ocupado" })).rejects.toThrow(/ya existe \(despacho previo sin limpiar\)/);
		expect(r.registry.liveNames()).toEqual(new Set());
		rmSync(left, { recursive: true });
		const result = await r.run({ task: "x y z", cwd: repo, worktree: true, setupCommand: "none", name: "ocupado" });
		expect(result.agent).toBe("ocupado");
		expect(of(fake, "worktree.create")).toHaveLength(1);
	});

	it("setupCommand \"none\" sin worktree → vale (no hay nada que ejecutar)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "uno dos tres", setupCommand: "none" });
		expect(result.agent).toBe("uno-dos-tres");
		expect(of(fake, "tab.create")).toHaveLength(1);
	});

	it("worktree:true desde el config (default) vale como el param", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = tmpRepo();
		const agentDir = mkdtempSync(join(tmpdir(), "herdr-wt-agent-"));
		tmpDirs.push(agentDir);
		mkdirSync(join(agentDir, "extensions-config"), { recursive: true });
		writeFileSync(join(agentDir, "extensions-config", "herdr-tools.json"), JSON.stringify({ worktree: true }));
		const r = rig(fake, { agentDir });
		const result = await r.run({ task: "uno dos tres", cwd: repo, setupCommand: "none" });
		expect(of(fake, "worktree.create")).toHaveLength(1);
		expect(r.registry.get("uno-dos-tres")?.worktree).toMatchObject({ repo });
		void result;
	});

	it("worktree que no es booleano → error", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = tmpRepo();
		const r = rig(fake);
		await expect(r.run({ task: "x y z", cwd: repo, worktree: "yes", setupCommand: "none" })).rejects.toThrow(/herdr-tools: herdr_dispatch worktree — debe ser true o false \(recibido "yes"\)/);
	});
});

describe("herdr_dispatch con worktree: rollback", () => {
	it("setup FAIL → worktree.remove sin force + branch -d; el error trae la cola de salida y dice qué pasó con el worktree; nada registrado", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "FAIL", "npm error code ELIFECYCLE\nnpm error errno 1");
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const dir = join(base, ".hd-worktrees", "uno-dos-tres");
		expect(err instanceof Error ? err.message : String(err)).toBe(
			`herdr-tools: herdr_dispatch setup "npm ci" — falló en el panel w3:p1 (__HERDR_SETUP_FAIL__); worktree ${dir} y rama hd/uno-dos-tres eliminados; salida del panel:\n❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL\nnpm error code ELIFECYCLE\nnpm error errno 1\n__HERDR_SETUP_FAIL__\n❯`,
		);
		expect(of(fake, "worktree.remove")).toEqual([{ workspace_id: "w3" }]);
		expect(existsSync(dir)).toBe(false);
		expect(fake.requests.some((q) => q.method === "agent.start")).toBe(false);
		expect(r.registry.live()).toEqual([]);
	});

	it("setup FAIL y el worktree quedó sucio → se conserva (worktree.remove sin force se niega) y el error lo dice", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "FAIL", "npm error code E404");
		fake.after("pane.send_keys", (req) => {
			if (req.params.pane_id === "w3:p1") writeFileSync(join(base, ".hd-worktrees", "uno-dos-tres", "npm-debug.log"), "a medias\n");
		});
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const dir = join(base, ".hd-worktrees", "uno-dos-tres");
		expect(err instanceof Error ? err.message : String(err)).toBe(
			`herdr-tools: herdr_dispatch setup "npm ci" — falló en el panel w3:p1 (__HERDR_SETUP_FAIL__); worktree ${dir} conservado: tiene cambios sin commitear (dirty: ?? npm-debug.log) — revisalos a mano; workspace w3 cerrado (el worktree sigue en disco); salida del panel:\n❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL\nnpm error code E404\n__HERDR_SETUP_FAIL__\n❯`,
		);
		// the workspace of a kept worktree is closed all the same (nothing stays open unwatched)
		expect(of(fake, "workspace.close")).toEqual([{ workspace_id: "w3" }]);
		expect(existsSync(join(dir, "npm-debug.log"))).toBe(true);
		expect(r.registry.live()).toEqual([]);
	});

	it("el workspace desaparece durante el setup (cerrado a mano) → rollback: se dice que ya no existía, nada queda registrado como vivo, el name se libera", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "FAIL", "boom");
		const gone = { error: { code: "workspace_not_found", message: "no such workspace 'w3'" } };
		fake.on("worktree.remove", () => gone);
		fake.on("workspace.close", () => gone);
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const message = err instanceof Error ? err.message : String(err);
		const dir = join(base, ".hd-worktrees", "uno-dos-tres");
		expect(message).toContain(`worktree ${dir} NO se pudo limpiar: su workspace ya no existe en herdr`);
		expect(message).toContain("; workspace w3 ya no existe en herdr (¿cerrado a mano?); salida del panel:\n");
		expect(message).not.toContain("TAMBIÉN falló");
		expect(existsSync(dir)).toBe(true);
		expect(r.registry.live()).toEqual([]);
		expect(r.registry.liveNames()).toEqual(new Set());
	});

	it("setup que no termina (timeout) → error con la última salida del panel y rollback", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "never", "instalando… 47%");
		fake.on("pane.wait_for_output", () => ({ error: { code: "timeout", message: "timed out waiting for output match" } }));
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const dir = join(base, ".hd-worktrees", "uno-dos-tres");
		expect(err instanceof Error ? err.message : String(err)).toBe(
			`herdr-tools: herdr_dispatch setup "npm ci" — no terminó en 10.0 min (panel w3:p1); worktree ${dir} y rama hd/uno-dos-tres eliminados; última salida del panel:\n❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL\ninstalando… 47%\n❯`,
		);
		expect(of(fake, "worktree.remove")).toEqual([{ workspace_id: "w3" }]);
		expect(existsSync(dir)).toBe(false);
	});

	it("agent.start falla tras el setup → rollback conservador del worktree (eliminado) y el error lo dice", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pane is not at a shell prompt" });
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "OK");
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const dir = join(base, ".hd-worktrees", "uno-dos-tres");
		expect(err instanceof Error ? err.message : String(err)).toBe(
			`herdr-tools: herdr_dispatch rollback (workspace w3) — herdr agent.start: agent_start_failed — pane is not at a shell prompt; worktree ${dir} y rama hd/uno-dos-tres eliminados`,
		);
		expect(existsSync(dir)).toBe(false);
		expect(of(fake, "worktree.remove")).toEqual([{ workspace_id: "w3" }]);
		expect(r.registry.live()).toEqual([]);
	});

	it("worktree conservado (sucio) y el close de su workspace falla en el rollback → el error menciona ambos y el despacho queda registrado como vivo", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo, base } = tmpRepo(["package-lock.json"]);
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		const r = rig(fake);
		fake.scriptSetup("w3:p1", "FAIL", "npm error code E404");
		fake.after("pane.send_keys", (req) => {
			if (req.params.pane_id === "w3:p1") writeFileSync(join(base, ".hd-worktrees", "uno-dos-tres", "npm-debug.log"), "a medias\n");
		});
		const err = await r.run({ task: "uno dos tres", cwd: repo, worktree: true }).catch((e: unknown) => e);
		const message = err instanceof Error ? err.message : String(err);
		expect(message).toMatch(
			/^herdr-tools: herdr_dispatch setup "npm ci" — falló en el panel w3:p1 \(__HERDR_SETUP_FAIL__\); worktree .*\.hd-worktrees\/uno-dos-tres conservado: tiene cambios sin commitear \(dirty: \?\? npm-debug\.log\) — revisalos a mano; y el close de workspace w3 TAMBIÉN falló: herdr workspace\.close: internal_error — boom — el despacho queda registrado como vivo: ciérralo con herdr_close/,
		);
		expect(message).toContain("; salida del panel:\n❯ npm ci && printf");
		expect(of(fake, "worktree.remove")).toEqual([]); // kept: never asked to remove
		expect(existsSync(join(base, ".hd-worktrees", "uno-dos-tres", "npm-debug.log"))).toBe(true);
		expect(r.registry.live().map((x) => [x.agent, x.topology, x.targetId])).toEqual([["uno-dos-tres", "workspace", "w3"]]);
	});
});
