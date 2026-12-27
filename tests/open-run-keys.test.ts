import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { openPanel, type OpenResult } from "../src/intents/open.ts";
import { runCommand, type RunResult } from "../src/intents/run.ts";
import { sendKeys, validateKey } from "../src/intents/keys.ts";
import { closeTargets } from "../src/intents/close.ts";
import { createLifecycle, type DispatchLifecycle } from "../src/lifecycle/lifecycle.ts";
import { status } from "../src/intents/status.ts";
import { sampleSnapshot } from "./fake-herdr.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { OwnedRegistry } from "../src/lifecycle/owned.ts";
import { LaunchRegistry } from "../src/lifecycle/launches.ts";
import { isRecord, type AgentInfo } from "../src/herdr-types.ts";
import { CHROME_READ, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p2", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };

interface Rig {
	client: HerdrClient;
	owned: OwnedRegistry;
	env: Record<string, string | undefined>;
	open(args: Record<string, unknown>): Promise<OpenResult>;
	run(args: Record<string, unknown>): Promise<RunResult>;
	keys(args: Record<string, unknown>): Promise<string>;
	close(args: { targets?: string[]; force?: boolean }): Promise<string>;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	/** Injected clock: `now` is bumped by `tickMs` on every call. */
	setClock(startMs: number, tickMs: number): void;
}

function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}): Rig {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env: herdrEnv });
	const owned = new OwnedRegistry();
	const clock = { now: 0, tick: 0, calls: 0 };
	const now = () => clock.now + clock.tick * clock.calls++;
	const registry = new DispatchRegistry();
	const lifecycle = createLifecycle({ client, registry, emit: () => {} });
	return {
		client,
		owned,
		env: herdrEnv,
		registry,
		lifecycle,
		open: (args) => openPanel(client, args, { env: herdrEnv, cwd: "/tmp", owned }),
		run: (args) => runCommand(client, args, { env: herdrEnv, cwd: "/tmp", owned, now }),
		keys: (args) => sendKeys(client, args, { env: herdrEnv }),
		close: (args) => closeTargets({ client, lifecycle, registry, owned, launches: new LaunchRegistry(), env: herdrEnv }, args),
		setClock: (startMs, tickMs) => {
			clock.now = startMs;
			clock.tick = tickMs;
			clock.calls = 0;
		},
	};
}

const calls = (server: FakeHerdr, method: string) => server.requests.filter((r) => r.method === method).map((r) => r.params);

describe("herdr_open (muestra GO/no-GO)", () => {
	it("topology tab: ids devueltos, tab.create grabado con focus:false y anclado a la workspace de esta sesión; el pane aparece en el snapshot", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "tab", label: "build" });
		expect(result).toMatchObject({ topology: "tab", workspaceId: "w1", tabId: "w1:t2", paneId: "w1:p3", label: "build" });
		expect(calls(fake, "tab.create")).toEqual([{ cwd: "/tmp", label: "build", workspace_id: "w1", focus: false }]);
		const snapshot = await r.client.snapshot();
		expect(snapshot.tabs.map((t) => t.tab_id)).toContain("w1:t2");
		expect(snapshot.panes.map((p) => p.pane_id)).toContain("w1:p3");
		expect(snapshot.panes.find((p) => p.pane_id === "w1:p3")).toMatchObject({ focused: false, cwd: "/tmp" });
		expect(r.owned.find("w1:t2")).toMatchObject({ kind: "opening", topology: "tab", targetId: "w1:t2", paneId: "w1:p3", status: "live" });
	});
});

describe("herdr_open: las otras dos topologías", () => {
	it("topology pane → pane.split de ESTE panel (HERDR_PANE_ID) con direction down, focus:false; se registra como opening", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "pane", direction: "down", cwd: "/tmp" });
		expect(result).toMatchObject({ topology: "pane", workspaceId: "w1", tabId: "w1:t1", paneId: "w1:p3", label: "" });
		expect(calls(fake, "pane.split")).toEqual([{ direction: "down", cwd: "/tmp", target_pane_id: "w1:p2", focus: false }]);
		expect(result.text).toMatch(/^Abierto pane w1:p3 \(split down de w1:p2, tab w1:t1\), sin foco, cwd \/tmp\./);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "opening", topology: "pane", targetId: "w1:p3" });
	});

	it("topology workspace → workspace.create con label por defecto = basename(cwd) y focus:false", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.open({ topology: "workspace", cwd: "/home/kx/dev/nyx" });
		expect(result).toMatchObject({ topology: "workspace", workspaceId: "w3", tabId: "w3:t1", paneId: "w3:p1", label: "nyx" });
		expect(calls(fake, "workspace.create")).toEqual([{ cwd: "/home/kx/dev/nyx", label: "nyx", focus: false }]);
		expect(result.text).toMatch(/^Abierto workspace w3 "nyx" \(tab w3:t1, pane w3:p1\), sin foco/);
		expect(r.owned.find("w3")).toMatchObject({ kind: "opening", topology: "workspace", targetId: "w3" });
	});
});

describe("herdr_open: validaciones antes de crear nada", () => {
	it("topology pane sin HERDR_PANE_ID → error; sin llamada de creación", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: undefined });
		await expect(r.open({ topology: "pane" })).rejects.toThrow(/^herdr-tools: herdr_open topology pane — HERDR_PANE_ID ausente/);
		expect(calls(fake, "pane.split")).toEqual([]);
	});

	it("cwd inexistente → error; topología o direction fuera de lista → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.open({ cwd: "/no/existe/37" })).rejects.toThrow(/herdr_open cwd — no existe/);
		await expect(r.open({ topology: "window" })).rejects.toThrow(/herdr_open topology — debe ser uno de tab\|pane\|workspace/);
		await expect(r.open({ topology: "tab", direction: "down" })).rejects.toThrow(/herdr_open direction — solo con topology pane/);
		expect(calls(fake, "tab.create")).toEqual([]);
	});
});

/** What the pane `pane.split` is about to create will "print": scripted as soon as the fake answers with its id. */
function scriptSplitOutput(server: FakeHerdr, output: string): void {
	server.after("pane.split", (_req, reply) => {
		const result = "result" in reply ? reply.result : undefined;
		const pane = isRecord(result) && isRecord(result.pane) ? result.pane.pane_id : undefined;
		if (typeof pane === "string") server.setReads({ ...server.reads(), [pane]: output });
	});
}

describe("herdr_run", () => {
	it("sin waitOutput: abre un pane propio (split right de ESTE panel), send_text + send_keys enter, fire-and-forget; el pane queda abierto y registrado como run", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ command: "npm test" });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: false, timedOut: false, matchedLine: null });
		expect(calls(fake, "pane.split")).toEqual([{ direction: "right", cwd: "/tmp", target_pane_id: "w1:p2", focus: false }]);
		expect(calls(fake, "pane.send_text")).toEqual([{ pane_id: "w1:p3", text: "npm test" }]);
		expect(calls(fake, "pane.send_keys")).toEqual([{ pane_id: "w1:p3", keys: ["enter"] }]);
		expect(calls(fake, "pane.wait_for_output")).toEqual([]);
		expect(result.text).toBe('Ejecutado en w1:p3: npm test (fire-and-forget; usa waitOutput si necesitas su salida). Pane propio w1:p3: queda abierto — ciérralo con herdr_close.');
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", topology: "pane", targetId: "w1:p3", status: "live" });
	});

	it("con waitOutput.match cumplida: wait_for_output con la sintaxis verificada, devuelve la línea y la salida limpia; el pane propio se cierra solo", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(1000, 7);
		scriptSplitOutput(fake, CHROME_READ + "\n$ npm test\n3 passed");
		const result = await r.run({ command: "npm test", waitOutput: { match: "3 passed" } });
		expect(calls(fake, "pane.wait_for_output")).toEqual([
			{ pane_id: "w1:p3", source: "recent", match: { type: "substring", value: "3 passed" }, timeout_ms: 600000, lines: 40, strip_ansi: true },
		]);
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: true, timedOut: false, matchedLine: "3 passed", waitedMs: 7 });
		// Clean output: the pi TUI chrome (rules, statusline) is gone.
		expect(result.output).toEqual([" todo listo", " 186 passed", "$ npm test", "3 passed"]);
		expect(result.text).toBe(
			'Ejecutado en w1:p3: npm test\nCoincidió en 7 ms (substring "3 passed"): 3 passed\n\n todo listo\n 186 passed\n$ npm test\n3 passed\n\n(pane propio w1:p3 cerrado)',
		);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(r.owned.find("w1:p3")).toBeUndefined();
	});

	it("con waitOutput.regex: match type regex", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ cargo build\nFinished dev [unoptimized] in 2.1s");
		const result = await r.run({ command: "cargo build", waitOutput: { regex: "^Finished .* in [0-9.]+s$", timeoutMs: 5000, lines: 10 } });
		expect(calls(fake, "pane.wait_for_output")).toEqual([
			{ pane_id: "w1:p3", source: "recent", match: { type: "regex", value: "^Finished .* in [0-9.]+s$" }, timeout_ms: 5000, lines: 10, strip_ansi: true },
		]);
		expect(result).toMatchObject({ timedOut: false, matchedLine: "Finished dev [unoptimized] in 2.1s", output: ["$ cargo build", "Finished dev [unoptimized] in 2.1s"] });
	});

	it("con waitOutput que no llega: herdr responde error code timeout → timedOut:true, waitedMs y la salida hasta ese momento (pane.read), SIN lanzar; el pane propio se cierra", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.setClock(5000, 1500);
		scriptSplitOutput(fake, "$ npm test\nRUN v3.0\n✓ tests/a.test.ts");
		const result = await r.run({ command: "npm test", waitOutput: { match: "never appears", timeoutMs: 1500 } });
		expect(calls(fake, "pane.read").at(-1)).toMatchObject({ pane_id: "w1:p3", source: "recent", strip_ansi: true, format: "text" });
		expect(result).toMatchObject({ paneId: "w1:p3", own: true, closed: true, timedOut: true, waitedMs: 1500, matchedLine: null });
		expect(result.output).toEqual(["$ npm test", "RUN v3.0", "✓ tests/a.test.ts"]);
		expect(result.text).toBe(
			'Ejecutado en w1:p3: npm test\nTIMEOUT tras 1500 ms esperando substring "never appears" — salida hasta ese momento:\n\n$ npm test\nRUN v3.0\n✓ tests/a.test.ts\n\n(pane propio w1:p3 cerrado)',
		);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
	});

	it("keep:true → el pane propio se conserva y sigue siendo de esta sesión (herdr_close lo cierra)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "$ dev server\nListening on 3000");
		const result = await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } });
		expect(result).toMatchObject({ closed: false, timedOut: false, matchedLine: "Listening on 3000" });
		expect(result.text).toMatch(/\n\n\(pane propio w1:p3 conservado: ciérralo con herdr_close\)$/);
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "run", status: "live" });
	});

	it("pane dado: existe → se usa sin crear nada ni cerrarlo; no existe → error que lista los paneles; keep con pane dado → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const given = await r.client.splitPane({ cwd: "/tmp", targetPaneId: "w1:p1" }); // an existing pane that is nobody's own
		fake.setReads({ ...fake.reads(), [given.paneId]: "(compilando)\nHOLA\n(done)" });
		const result = await r.run({ command: "echo HOLA", pane: given.paneId, waitOutput: { match: "HOLA" } });
		expect(result).toMatchObject({ paneId: given.paneId, own: false, closed: false, matchedLine: "HOLA" });
		expect(calls(fake, "pane.split")).toHaveLength(1); // the test's own, none from herdr_run
		expect(calls(fake, "pane.close")).toEqual([]);
		await expect(r.run({ command: "ls", pane: "w9:p9" })).rejects.toThrow(/^herdr-tools: herdr_run pane "w9:p9" — no existe; paneles sin agente: /);
		expect(calls(fake, "pane.send_text")).toHaveLength(1);
		await expect(r.run({ command: "ls", pane: "w1:p2", keep: true })).rejects.toThrow(/herdr_run keep — solo sin pane/);
	});

	it("waitOutput con ambos (match y regex) o ninguno, o regex inválida → error ANTES de cualquier efecto", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ command: "ls", waitOutput: { match: "a", regex: "b" } })).rejects.toThrow(/herdr_run waitOutput — exactamente uno de match o regex \(recibido ambos\)/);
		await expect(r.run({ command: "ls", waitOutput: { timeoutMs: 5 } })).rejects.toThrow(/herdr_run waitOutput — exactamente uno de match o regex \(recibido ninguno\)/);
		await expect(r.run({ command: "ls", waitOutput: { regex: "(" } })).rejects.toThrow(/herdr_run waitOutput.regex — regex inválida/);
		await expect(r.run({ command: "ls", waitOutput: { match: "x", timeoutMs: -1 } })).rejects.toThrow(/herdr_run waitOutput.timeoutMs — debe ser un entero ≥ 0/);
		await expect(r.run({ command: "ls", waitOutput: { match: "x", lines: 0 } })).rejects.toThrow(/herdr_run waitOutput.lines — debe ser un entero ≥ 1/);
		await expect(r.run({ command: "   " })).rejects.toThrow(/herdr_run command — vacío/);
		expect(calls(fake, "pane.split")).toEqual([]);
		expect(calls(fake, "pane.send_text")).toEqual([]);
	});

	it("el pane propio se cierra también cuando wait_for_output falla con otro código (pane_not_found) y el error original viaja", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("pane.wait_for_output", { code: "pane_not_found", message: "pane w1:p3 not found" });
		await expect(r.run({ command: "ls", waitOutput: { match: "x" } })).rejects.toThrow(/^herdr-tools: herdr pane.wait_for_output: pane_not_found — pane w1:p3 not found; pane propio w1:p3 cerrado$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
	});
});

describe("herdr_keys", () => {
	it("target = pane_id → pane.send_keys {pane_id, keys} con la sintaxis verificada (ctrl+c, no ctrl-c)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const text = await r.keys({ target: "w2:p1", keys: ["ctrl+c", "up", "enter"] });
		expect(calls(fake, "pane.send_keys")).toEqual([{ pane_id: "w2:p1", keys: ["ctrl+c", "up", "enter"] }]);
		expect(calls(fake, "agent.send_keys")).toEqual([]);
		expect(text).toBe("Teclas enviadas a w2:p1: ctrl+c, up, enter");
	});

	it("target = nombre de agente → agent.send_keys {target, keys}", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const text = await r.keys({ target: "alpha", keys: ["esc"] });
		expect(calls(fake, "agent.send_keys")).toEqual([{ target: "alpha", keys: ["esc"] }]);
		expect(text).toBe("Teclas enviadas a alpha: esc");
	});

	it("tecla inválida → error que lista la sintaxis válida, ANTES de llamar a herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.keys({ target: "w1:p2", keys: ["ctrl-c"] })).rejects.toThrow(/^herdr-tools: herdr_keys keys — "ctrl-c" no es una tecla válida — /);
		await expect(r.keys({ target: "w1:p2", keys: ["texto crudo"] })).rejects.toThrow(/herdr_keys keys — "texto crudo" no es una tecla válida/);
		await expect(r.keys({ target: "w1:p2", keys: ["<Esc>"] })).rejects.toThrow(/"\<Esc\>" no es una tecla válida/);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
		// What the error teaches: the verified grammar.
		const message = await messageOf(r.keys({ target: "w1:p2", keys: ["pageup"] }));
		expect(message).toMatch(/nombres: enter, return, esc, escape, tab, backspace, bs, space, up, down, left, right, minus, plus, comma, period, semicolon, slash, backslash, quote, f1\.\.f99/);
		expect(message).toMatch(/mod\+…\+base con mod ctrl\|control\|shift\|alt\|super\|meta\|cmd \(ctrl\+c, shift\+tab, alt\+x\)/);
		expect(message).toMatch(/sin guiones: ctrl-c NO vale, es ctrl\+c/);
	});

	it("la gramática validada en cliente: nombres, f-teclas, un carácter, mod+base, C-c; no home/pageup/espacio", () => {
		for (const ok of ["enter", "ESCAPE", "f12", "h", "ñ", "+", "ctrl+c", "control+c", "C-c", "shift+tab", "ctrl+shift+enter", "alt+1", "ctrl+."]) {
			expect(validateKey(ok), ok).toBeUndefined();
		}
		for (const bad of ["ctrl-c", "pageup", "home", "hi", "a b", " ", "ctrl+", "ctrl+control", "ctrl+,", "M-x", "<Esc>"]) {
			expect(validateKey(bad), bad).toBeDefined();
		}
	});

	it("panel inexistente / agente desconocido → error que lista los paneles y agentes; el propio panel → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.keys({ target: "w9:p9", keys: ["enter"] })).rejects.toThrow(/^herdr-tools: herdr_keys target "w9:p9" — no existe; paneles sin agente: w1:p2; agentes: /);
		await expect(r.keys({ target: "nobody", keys: ["enter"] })).rejects.toThrow(/herdr_keys target "nobody" — no existe; paneles sin agente: w1:p2; agentes: /);
		await expect(r.keys({ target: "w1:p2", keys: ["enter"] })).rejects.toThrow(/herdr_keys target — es tu propio panel \(w1:p2\): no te envías teclas a ti mismo/);
		await expect(r.keys({ target: "w1:p2", keys: [] })).rejects.toThrow(/herdr_keys keys — vacío/);
		// Only the two lookups that herdr refused were sent; nothing reached a pane.
		expect(calls(fake, "pane.send_keys")).toEqual([{ pane_id: "w9:p9", keys: ["enter"] }]);
		expect(calls(fake, "agent.send_keys")).toEqual([{ target: "nobody", keys: ["enter"] }]);
	});
});

/** Message of the error `promise` rejects with ("" when it resolves): for assertions on an error's text. */
async function messageOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

describe("herdr_close extendido", () => {
	it("un opening de esta sesión se cierra sin force por tab_id o por su pane_id; idempotente después", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "tab", label: "build" });
		expect(await r.close({ targets: ["w1:p3"] })).toBe(`${opened.tabId} cerrado (tab ${opened.tabId})`);
		expect(calls(fake, "tab.close")).toEqual([{ tab_id: opened.tabId }]);
		expect(r.owned.find(opened.tabId)).toBeUndefined();
		// Idempotent: the second close finds nothing of this session and nothing in herdr.
		expect(await r.close({ targets: [opened.tabId] })).toMatch(/^w1:t2 no existe — workspaces: /);
	});

	it("un run con keep se cierra sin force (pane.close); un despacho propio sigue su camino (lifecycle.close)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "Listening");
		await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } });
		expect(await r.close({ targets: ["w1:p3"] })).toBe("w1:p3 cerrado (pane w1:p3)");
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		// A dispatch of this session: closed by the lifecycle, named by its agent (unchanged behavior).
		r.registry.add({ agent: "beta", taskId: "hd-1", topology: "pane", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/x", keepOpen: true, createdAt: 0, status: "live", kind: "pi", title: "t" });
		expect(await r.close({ targets: ["beta"] })).toBe("beta cerrado (pane w2:p1)");
	});

	it("un panel ajeno sin force → se niega explicando qué hay vivo ahí (agente o shell); con force → se cierra", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await r.close({ targets: ["w1:p1"] })).toBe("w1:p1 NO cerrado — no lo creó esta sesión (pane w1:p1) y hay vivo ahí: alpha (w1:p1, pi, working); usa force:true para cerrarlo igual");
		expect(await r.close({ targets: ["w2:p2"] })).toBe("w2:p2 NO cerrado — no lo creó esta sesión (pane w2:p2) y hay vivo ahí: w2:p2 (claude, done, sin nombre); usa force:true para cerrarlo igual");
		expect(await r.close({ targets: ["nyx"] })).toBe('nyx NO cerrado — no lo creó esta sesión (workspace w2 "nyx") y hay vivo ahí: beta (w2:p1, pi, idle), w2:p2 (claude, done, sin nombre); usa force:true para cerrarlo igual');
		expect(await r.close({ targets: ["w1:p1", "nyx"], force: true })).toBe('w1:p1 cerrado (pane w1:p1)\nnyx cerrado (workspace w2)');
		expect(calls(fake, "workspace.close")).toEqual([{ workspace_id: "w2" }]);
		expect((await r.client.snapshot()).workspaces.map((w) => w.workspace_id)).toEqual(["w1"]);
	});

	it("el propio panel nunca se cierra (ni con force); un objetivo desconocido dice qué hay; un tab ajeno vacío sin agente también exige force", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await r.close({ targets: ["w1:p2"] })).toBe("w1:p2 NO cerrado — es tu propio panel: no te cierres a ti mismo");
		expect(await r.close({ targets: ["w1:p2"], force: true })).toBe("w1:p2 NO cerrado — es tu propio panel: no te cierres a ti mismo");
		expect(await r.close({ targets: ["nada-de-nada"] })).toMatch(/^nada-de-nada no existe — workspaces: w1 "pi-herdr", w2 "nyx"; tabs: w1:t1, w2:t1; paneles sin agente: w1:p2; agentes: /);
		// A tab that contains this session's own pane is never closed either, force or not.
		expect(await r.close({ targets: ["w1:t1"], force: true })).toBe("w1:t1 NO cerrado — contiene tu propio panel (w1:p2): cierra los demás pane_ids uno a uno");
	});
});

describe("ronda 2 (#37 review)", () => {
	it("B1 close: un agente en un pane HERMANO de un tab abierto por esta sesión → sin force se niega nombrándolo; con force cierra el tab", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "tab", label: "build" });
		// Somebody started an agent in another pane of that tab (not the pane the opening created).
		await r.client.splitPane({ cwd: "/tmp", targetPaneId: opened.paneId });
		const snap = await r.client.snapshot();
		const sibling = snap.panes.find((p) => p.tab_id === opened.tabId && p.pane_id !== opened.paneId);
		if (!sibling) throw new Error("no sibling pane in the fake");
		fake.setSnapshot({ ...snap, agents: [...snap.agents, gamma(sibling.pane_id, opened.tabId)] });
		expect(await r.close({ targets: [opened.tabId] })).toBe("w1:t2 NO cerrado — es de esta sesión pero hay vivo ahí: gamma (w1:p4, pi, idle); usa force:true para cerrarlo igual");
		expect(calls(fake, "tab.close")).toEqual([]);
		expect(await r.close({ targets: [opened.tabId], force: true })).toBe("w1:t2 cerrado (tab w1:t2)");
		expect(calls(fake, "tab.close")).toEqual([{ tab_id: opened.tabId }]);
	});

	it("B2 run: el panel propio (HERDR_PANE_ID) no recibe comandos — error antes de teclear nada", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ command: "ls", pane: "w1:p2" })).rejects.toThrow(/^herdr-tools: herdr_run pane — es tu propio panel \(w1:p2\): no recibe comandos/);
		expect(calls(fake, "pane.send_text")).toEqual([]);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
	});

	it("3 close: un opening-pane dentro del tab que contiene tu panel NO se cuela por el id del tab: el tab se niega (contiene tu panel); el pane sí se cierra por su id", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "pane" }); // split of w1:p2 → lives in w1:t1, this session's tab
		expect(opened.tabId).toBe("w1:t1");
		expect(await r.close({ targets: ["w1:t1"] })).toBe("w1:t1 NO cerrado — contiene tu propio panel (w1:p2): cierra los demás pane_ids uno a uno");
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(await r.close({ targets: [opened.paneId] })).toBe("w1:p3 cerrado (pane w1:p3)");
	});

	it("4 keys: el nombre del propio agente (su pane es HERDR_PANE_ID) también se niega, sin llamar a herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: "w1:p1" }); // alpha's pane
		await expect(r.keys({ target: "alpha", keys: ["esc"] })).rejects.toThrow(/^herdr-tools: herdr_keys target — es tu propio panel \(w1:p1, agente "alpha"\): no te envías teclas a ti mismo/);
		expect(calls(fake, "agent.send_keys")).toEqual([]);
	});

	it("5 status: marca los paneles sin agente abiertos por esta sesión (abierto / run de esta sesión), y no los demás", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "tab", label: "build" }); // w1:p3
		scriptSplitOutput(fake, "Listening");
		await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } }); // w1:p4
		const text = await status(r.client, { lines: 0 }, { home: "/home/kx", owned: r.owned.live() });
		expect(text).toContain("○ w1:p3 (sin agente) /tmp (abierto por esta sesión)");
		expect(text).toContain("○ w1:p4 (sin agente) /tmp (run de esta sesión)");
		expect(text).toContain("○ w1:p2 (sin agente) ~/dev/pi-herdr\n");
	});
});

/** A named pi agent for the fake snapshot (alpha's record, renamed and moved). */
function gamma(paneId: string, tabId: string): AgentInfo {
	const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha");
	if (!alpha) throw new Error("sample snapshot has no alpha");
	return { ...alpha, name: "gamma", pane_id: paneId, tab_id: tabId, agent_status: "idle" };
}
