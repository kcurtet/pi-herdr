/**
 * `src/lifecycle/setup.ts` (#38, spec §5.3): the setup command of a worktree dispatch —
 * how `setupCommand` is read (pure), what the lockfiles imply (pure, real tmpdirs), the
 * sentinel line typed into the pane, the in-process mutex (injected clock) and the run
 * itself against the fake server (OK / FAIL / timeout, output tail).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import {
	createSetupQueue,
	createSetupRunner,
	parseSetupMode,
	resolveSetupCommand,
	SETUP_OUTPUT_TAIL_CHARS,
	SetupError,
	setupNote,
} from "../src/lifecycle/setup.ts";
import { detectSetupCommand, LOCKFILE_COMMANDS, SETUP_SENTINEL_RE, SETUP_TIMEOUT_MS, setupCommandLine } from "../src/intents/worktree.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A directory with those (empty) files; nested paths create their directories. */
function tmpDir(files: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-setup-"));
	tmpDirs.push(dir);
	for (const f of files) {
		mkdirSync(join(dir, f, ".."), { recursive: true });
		writeFileSync(join(dir, f), "");
	}
	return dir;
}

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };
function client(server: FakeHerdr): HerdrClient {
	return createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
}

describe("parseSetupMode (pura)", () => {
	it("con worktree: omitido → auto (detección por lockfile); \"auto\" → auto", () => {
		expect(parseSetupMode({ setupCommand: undefined, worktree: true })).toEqual({ kind: "auto" });
		expect(parseSetupMode({ setupCommand: "auto", worktree: true })).toEqual({ kind: "auto" });
	});

	it("\"none\" → sin setup, con o sin worktree; los espacios de alrededor no lo convierten en un comando llamado none", () => {
		expect(parseSetupMode({ setupCommand: "none", worktree: true })).toEqual({ kind: "none" });
		expect(parseSetupMode({ setupCommand: "none", worktree: false })).toEqual({ kind: "none" });
		expect(parseSetupMode({ setupCommand: " none ", worktree: false })).toEqual({ kind: "none" });
		expect(parseSetupMode({ setupCommand: " auto ", worktree: true })).toEqual({ kind: "auto" });
	});

	it("varias líneas → error temprano (el panel teclea una sola línea: las primeras correrían sin certificar su fin)", () => {
		for (const multi of ["npm ci\nnpm run build", "npm ci\rmore"]) {
			expect(() => parseSetupMode({ setupCommand: multi, worktree: true })).toThrow(/^herdr-tools: herdr_dispatch setupCommand — una sola línea, por favor \(recibido con saltos\): encadena con &&$/);
		}
	});

	it("termina en un conector (& | && \\) → error temprano (el shell lo daría por incompleto y el setup moriría en timeout)", () => {
		for (const [literal, tail] of [["npm ci &&", "&&"], ["npm ci |", "|"], ["npm ci &", "&"], ["npm ci \\", "\\"]]) {
			expect(() => parseSetupMode({ setupCommand: literal, worktree: true })).toThrow(`herdr-tools: herdr_dispatch setupCommand ${JSON.stringify(literal)} — termina en "${tail}": el comando queda incompleto y no se puede certificar su fin`);
		}
	});

	it("con `;` dentro → error temprano (el sentinel solo certifica el ÚLTIMO comando simple: `npm ci; echo ok` da OK aunque npm ci falle)", () => {
		for (const literal of ["npm ci; echo ok", "npm ci ; echo ok", "npm ci; echo ok ;", "a;b;c"]) {
			expect(() => parseSetupMode({ setupCommand: literal, worktree: true })).toThrow(
				`herdr-tools: herdr_dispatch setupCommand ${JSON.stringify(literal)} — lleva ";": el sentinel solo certifica el último comando simple (npm ci; echo ok daría OK aunque npm ci fallara) — encadena con &&`,
			);
		}
	});

	it("empieza por # → error temprano (comentario: nada correría y el setup moriría en el timeout de 10 min)", () => {
		for (const literal of ["# npm ci", "   #npm ci"]) {
			expect(() => parseSetupMode({ setupCommand: literal, worktree: true })).toThrow(`herdr-tools: herdr_dispatch setupCommand ${JSON.stringify(literal)} — empieza por "#": en el shell es un comentario y nada correría (moriría en el timeout de 10 min)`);
		}
		// a `#` that is not a comment start (inside a word) is the user's business
		expect(parseSetupMode({ setupCommand: "npm ci --tag v1#2", worktree: true })).toEqual({ kind: "literal", command: "npm ci --tag v1#2" });
	});

	it("sin worktree y omitido → none (cero regresión: nada que ejecutar)", () => {
		expect(parseSetupMode({ setupCommand: undefined, worktree: false })).toEqual({ kind: "none" });
	});

	it("con worktree: cualquier otro texto → literal (case-sensitive, `&&` intactos, recortado)", () => {
		expect(parseSetupMode({ setupCommand: "npm install && npm run build", worktree: true })).toEqual({ kind: "literal", command: "npm install && npm run build" });
		expect(parseSetupMode({ setupCommand: "NONE", worktree: true })).toEqual({ kind: "literal", command: "NONE" });
		expect(parseSetupMode({ setupCommand: "  make build  ", worktree: true })).toEqual({ kind: "literal", command: "make build" });
	});

	it("un `;` final se recorta (verificado en real: `cmd ; && printf …` rompe la línea entera y el setup muere en timeout)", () => {
		expect(parseSetupMode({ setupCommand: "npm ci;", worktree: true })).toEqual({ kind: "literal", command: "npm ci" });
		expect(parseSetupMode({ setupCommand: "npm ci ; ", worktree: true })).toEqual({ kind: "literal", command: "npm ci" });
	});

	it("vacío → error de validación que sugiere \"none\"", () => {
		for (const empty of ["", "   "]) {
			expect(() => parseSetupMode({ setupCommand: empty, worktree: true })).toThrow(/^herdr-tools: herdr_dispatch setupCommand — vacío: usa "none" para desactivar el setup o da un comando real$/);
		}
	});

	it("sin worktree: \"auto\" o un literal → error temprano (ejecutarlo en el cwd real es un efecto no pedido)", () => {
		expect(() => parseSetupMode({ setupCommand: "auto", worktree: false })).toThrow(/^herdr-tools: herdr_dispatch setupCommand "auto" — solo aplica con worktree:true \(ejecutarlo en el directorio real es un efecto no pedido\)$/);
		expect(() => parseSetupMode({ setupCommand: "npm ci", worktree: false })).toThrow(/^herdr-tools: herdr_dispatch setupCommand "npm ci" — solo aplica con worktree:true/);
	});
});

describe("detectSetupCommand (lockfiles reales, prioridad fija de §5.3)", () => {
	it("el mapa completo, en orden de prioridad", () => {
		expect(LOCKFILE_COMMANDS).toEqual([
			{ file: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile" },
			{ file: "bun.lock", command: "bun install" },
			{ file: "bun.lockb", command: "bun install" },
			{ file: "yarn.lock", command: "yarn install --immutable" },
			{ file: "uv.lock", command: "uv sync --locked" },
			{ file: "package-lock.json", command: "npm ci" },
		]);
	});

	it("pnpm gana sobre package-lock.json; uv gana a npm pero pierde con yarn; bun.lock y bun.lockb dan lo mismo", () => {
		expect(detectSetupCommand(tmpDir(["pnpm-lock.yaml", "package-lock.json"]))).toBe("pnpm install --frozen-lockfile");
		expect(detectSetupCommand(tmpDir(["uv.lock", "package-lock.json"]))).toBe("uv sync --locked");
		expect(detectSetupCommand(tmpDir(["uv.lock", "yarn.lock"]))).toBe("yarn install --immutable");
		expect(detectSetupCommand(tmpDir(["bun.lockb"]))).toBe("bun install");
		expect(detectSetupCommand(tmpDir(["package-lock.json"]))).toBe("npm ci");
	});

	it("sin lockfile conocido → undefined (un package.json solo no cuenta; un lockfile en un subdirectorio tampoco)", () => {
		expect(detectSetupCommand(tmpDir(["package.json"]))).toBeUndefined();
		expect(detectSetupCommand(tmpDir(["sub/pnpm-lock.yaml"]))).toBeUndefined();
	});
});

describe("resolveSetupCommand (el comando que corre, o el error que sugiere una salida)", () => {
	it("none → nada; literal → él mismo; auto → lo que diga el lockfile de la raíz del repo", () => {
		expect(resolveSetupCommand({ kind: "none" }, { repoRoot: "/repo" })).toBeUndefined();
		expect(resolveSetupCommand({ kind: "literal", command: "make build" }, { repoRoot: "/repo" })).toBe("make build");
		expect(resolveSetupCommand({ kind: "auto" }, { repoRoot: tmpDir(["yarn.lock"]) })).toBe("yarn install --immutable");
	});

	it("auto sin lockfile conocido → error con la lista de lockfiles y la sugerencia (\"none\" o literal)", () => {
		const repoRoot = tmpDir(["package.json"]);
		expect(() => resolveSetupCommand({ kind: "auto" }, { repoRoot })).toThrow(
			`herdr-tools: herdr_dispatch setupCommand "auto" — ningún lockfile conocido en ${repoRoot} (pnpm-lock.yaml | bun.lock | bun.lockb | yarn.lock | uv.lock | package-lock.json): pasa setupCommand "none" o un comando literal`,
		);
	});
});

describe("sentinel (Fase 0 de #38: portable a sh/bash/zsh/fish, sin eco)", () => {
	it("la línea tecleada nunca contiene el sentinel final: `cmd && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL`", () => {
		expect(setupCommandLine("npm ci")).toBe(`npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL`);
	});

	it("el regex anclado casa solo con la línea final del sentinel, nunca con el eco del comando", () => {
		const re = new RegExp(SETUP_SENTINEL_RE);
		expect(re.test("__HERDR_SETUP_OK__")).toBe(true);
		expect(re.test("__HERDR_SETUP_FAIL__")).toBe(true);
		expect(re.test("__HERDR_SETUP_FAIL__  ")).toBe(true);
		expect(re.test("❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL")).toBe(false);
		expect(re.test("npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL")).toBe(false);
		expect(re.test("__HERDR_SETUP_OK__ extra")).toBe(false);
		expect(re.test("prefix __HERDR_SETUP_OK__")).toBe(false);
	});
});

describe("setupNote", () => {
	it("Setup OK (<cmd>, <duración>).; la espera en cola solo si superó 1 s", () => {
		expect(setupNote({ command: "npm ci", elapsedMs: 820, queuedMs: 300 })).toBe("Setup OK (npm ci, 820 ms).");
		expect(setupNote({ command: "npm ci", elapsedMs: 12_400, queuedMs: 300 })).toBe("Setup OK (npm ci, 12.4 s).");
		expect(setupNote({ command: "npm ci", elapsedMs: 12_400, queuedMs: 1000 })).toBe("Setup OK (npm ci, 12.4 s; 1.0 s esperando otro setup).");
		expect(setupNote({ command: "npm ci", elapsedMs: 12_400, queuedMs: 999 })).toBe("Setup OK (npm ci, 12.4 s).");
	});

	it("constantes de la spec: timeout 10 min, cola de salida ~2000 chars", () => {
		expect(SETUP_TIMEOUT_MS).toBe(600_000);
		expect(SETUP_OUTPUT_TAIL_CHARS).toBe(2000);
	});
});

describe("createSetupQueue: mutex en proceso (reloj inyectado, sin sleeps)", () => {
	it("dos setups seguidos corren uno tras otro: el segundo no entra hasta que el primero acaba", async () => {
		const serialize = createSetupQueue();
		const events: string[] = [];
		let release: (() => void) | undefined;
		const first = serialize(async () => {
			events.push("primero:entra");
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			events.push("primero:sale");
		});
		const second = serialize(async () => {
			events.push("segundo:entra");
		});
		// Every microtask queued so far runs before a macrotask: the second is chained on the first, which has not finished
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(events).toEqual(["primero:entra"]);
		release!();
		await Promise.all([first, second]);
		expect(events).toEqual(["primero:entra", "primero:sale", "segundo:entra"]);
	});

	it("un fallo no se propaga al siguiente: el que sigue corre igual y el fallo del primero llega a quien le esperaba", async () => {
		const serialize = createSetupQueue();
		const events: string[] = [];
		const first = serialize(async () => {
			events.push("primero");
			throw new Error("setup uno falló");
		});
		const second = serialize(async () => {
			events.push("segundo");
			return "ok";
		});
		await expect(first).rejects.toThrow("setup uno falló");
		await expect(second).resolves.toBe("ok");
		expect(events).toEqual(["primero", "segundo"]);
	});

	it("cuenta la espera en cola con el reloj inyectado: 0 sin cola, lo que duró la espera con cola (sin sleeps fijos)", async () => {
		let now = 10_000;
		const serialize = createSetupQueue({ now: () => now });
		expect(await serialize(() => Promise.resolve("sin cola"))).toBe("sin cola");
		let release: () => void = () => {};
		let started: () => void = () => {};
		const firstStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const first = serialize(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
					started();
				}),
		);
		const second = serialize(({ queuedMs }) => Promise.resolve(queuedMs));
		await firstStarted;
		now += 2_500;
		release();
		await first;
		expect(await second).toBe(2_500);
	});
});

describe("createSetupRunner contra el fake: sentinel en el panel raíz", () => {
	it("OK: send_text con la línea del sentinel + enter, luego wait_for_output con la regex anclada; devuelve comando y tiempos; la cola no cuenta sin espera", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.scriptSetup(created.paneId, "OK", "added 3 packages");
		const run = await createSetupRunner({ client: client(fake), now: () => 5_000 }).run({ paneId: created.paneId, command: "npm ci" });
		const typed = fake.requests.filter((r) => r.method === "pane.send_text" || r.method === "pane.send_keys" || r.method === "pane.wait_for_output");
		expect(typed.map((r) => [r.method, r.params])).toEqual([
			["pane.send_text", { pane_id: created.paneId, text: `npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL` }],
			["pane.send_keys", { pane_id: created.paneId, keys: ["enter"] }],
			["pane.wait_for_output", { pane_id: created.paneId, source: "recent", match: { type: "regex", value: SETUP_SENTINEL_RE }, timeout_ms: SETUP_TIMEOUT_MS, lines: 40, strip_ansi: true }],
		]);
		expect(run).toEqual({ command: "npm ci", elapsedMs: 0, queuedMs: 0 });
	});

	it("FAIL: el sentinel FAIL → error con el comando y la cola de salida (stdout y stderr del panel)", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.scriptSetup(created.paneId, "FAIL", "npm error code E404\nnpm error 404 Not Found");
		const err = await createSetupRunner({ client: client(fake) }).run({ paneId: created.paneId, command: "npm ci" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SetupError);
		expect((err as SetupError)).toMatchObject({
			command: "npm ci",
			why: "falló en el panel w3:p1 (__HERDR_SETUP_FAIL__)",
			output: 'salida del panel:\n❯ npm ci && printf \'__HERDR_SETUP_%s__\\n\' OK || printf \'__HERDR_SETUP_%s__\\n\' FAIL\nnpm error code E404\nnpm error 404 Not Found\n__HERDR_SETUP_FAIL__\n❯',
		});
		expect((err as Error).message).toBe(`herdr-tools: setup "npm ci" — ${(err as SetupError).why}; ${(err as SetupError).output}`);
	});

	it("un literal que imprime __HERDR_SETUP_OK__ y luego falla → FAIL: decide el ÚLTIMO sentinel del panel (el del printf), no el primero que casó (su eco)", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		// what `echo __HERDR_SETUP_OK__ && false` leaves on the pane: its own OK line, then the printf's FAIL
		fake.scriptSetup(created.paneId, "FAIL", "__HERDR_SETUP_OK__\nalgo falló");
		const err = await createSetupRunner({ client: client(fake) }).run({ paneId: created.paneId, command: "echo __HERDR_SETUP_OK__ && false" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SetupError);
		expect((err as SetupError).why).toBe(`falló en el panel ${created.paneId} (__HERDR_SETUP_FAIL__)`);
		expect((err as SetupError).output).toContain("__HERDR_SETUP_OK__\nalgo falló\n__HERDR_SETUP_FAIL__");
	});

	it("un literal que imprime __HERDR_SETUP_FAIL__ y acaba bien → OK por el mismo motivo (el último sentinel manda)", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.scriptSetup(created.paneId, "OK", "__HERDR_SETUP_FAIL__\ny sin embargo siguió");
		const run = await createSetupRunner({ client: client(fake), now: () => 0 }).run({ paneId: created.paneId, command: "echo __HERDR_SETUP_FAIL__ && true" });
		expect(run).toEqual({ command: "echo __HERDR_SETUP_FAIL__ && true", elapsedMs: 0, queuedMs: 0 });
	});

	it("timeout (herdr: error code \"timeout\") → error que lo dice, con las últimas líneas leídas del panel", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.scriptSetup(created.paneId, "never", "instalando… 47%");
		fake.on("pane.wait_for_output", () => ({ error: { code: "timeout", message: "timed out waiting for output match" } }));
		const err = await createSetupRunner({ client: client(fake) }).run({ paneId: created.paneId, command: "npm ci", timeoutMs: 1_000 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SetupError);
		expect((err as SetupError)).toMatchObject({ command: "npm ci", why: "no terminó en 1.0 s (panel w3:p1)" });
		expect((err as Error).message).toBe("herdr-tools: setup \"npm ci\" — no terminó en 1.0 s (panel w3:p1); última salida del panel:\n❯ npm ci && printf '__HERDR_SETUP_%s__\\n\' OK || printf \'__HERDR_SETUP_%s__\\n\' FAIL\ninstalando… 47%\n❯");
	});

	it("la cola de salida se corta a ~2000 chars por el final", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.scriptSetup(created.paneId, "FAIL", Array.from({ length: 300 }, (_, i) => `línea de salida número ${i}`).join("\n"));
		const err = await createSetupRunner({ client: client(fake) }).run({ paneId: created.paneId, command: "npm ci" }).catch((e: unknown) => e);
		const message = (err as Error).message;
		expect(message).toContain("línea de salida número 299");
		expect(message).not.toContain("línea de salida número 0\n");
		expect(message.length).toBeLessThan(SETUP_OUTPUT_TAIL_CHARS + 400);
	});

	it("otro error de herdr en la espera viaja tal cual (no es un fallo del setup)", async () => {
		fake = await startFakeHerdr();
		const created = await client(fake).createWorktree({ cwd: "/repo", branch: "hd/x", path: "/.hd-worktrees/x", label: "x" });
		fake.on("pane.wait_for_output", () => ({ error: { code: "pane_not_found", message: `pane ${created.paneId} not found` } }));
		const err = await createSetupRunner({ client: client(fake) }).run({ paneId: created.paneId, command: "npm ci" }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
		expect((err as Error).message).toBe(`herdr-tools: herdr pane.wait_for_output: pane_not_found — pane ${created.paneId} not found`);
	});
});
