import { afterEach, describe, expect, it } from "vitest";
import { gitRunner } from "../src/git.ts";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { openPanel, type OpenResult } from "../src/intents/open.ts";
import { runCommand, type RunResult } from "../src/intents/run.ts";
import { sendKeys, validateKey } from "../src/intents/keys.ts";
import { closeTargets } from "../src/intents/close.ts";
import { status } from "../src/intents/status.ts";
import { sampleSnapshot } from "./fake-herdr.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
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
	/** Injected clock: `now` is bumped by `tickMs` on every call. */
	setClock(startMs: number, tickMs: number): void;
}

/** `seated` is the caller's cwd for the admission of a given pane (NUT-193): /tmp by default — an own pane's cwd, so a run pane just opened is reached by rule 2 as well as rule 1. */
function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}, seated = "/tmp"): Rig {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env: herdrEnv });
	const owned = new OwnedRegistry();
	const clock = { now: 0, tick: 0, calls: 0 };
	const now = () => clock.now + clock.tick * clock.calls++;
	return {
		client,
		owned,
		env: herdrEnv,
		open: (args) => openPanel(client, args, { env: herdrEnv, cwd: "/tmp", owned }),
		run: (args) => runCommand(client, args, { env: herdrEnv, cwd: "/tmp", owned, now, ownPanes: owned.live().filter((r) => r.kind === "run").map((r) => r.paneId) }),
		keys: (args) => sendKeys(client, args, { env: herdrEnv, cwd: seated, ownPanes: owned.live().filter((r) => r.kind === "run").map((r) => r.paneId) }),
		close: (args) => closeTargets({ client, owned, launches: new LaunchRegistry(), env: herdrEnv, git: { run: gitRunner } }, args),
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
		expect(result.text).toMatch(/^Opened pane w1:p3 \(split down of w1:p2, tab w1:t1\), without focus, cwd \/tmp\./);
		expect(r.owned.find("w1:p3")).toMatchObject({ kind: "opening", topology: "pane", targetId: "w1:p3" });
	});

	it("topology workspace → workspace.create con label por defecto = basename(cwd) y focus:false", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// NUT-235: a cwd no workspace holds (the sample's nyx workspace sits in /home/kx/dev/nyx).
		const result = await r.open({ topology: "workspace", cwd: "/tmp" });
		expect(result).toMatchObject({ topology: "workspace", workspaceId: "w3", tabId: "w3:t1", paneId: "w3:p1", label: "tmp" });
		expect(calls(fake, "workspace.create")).toEqual([{ cwd: "/tmp", label: "tmp", focus: false }]);
		expect(result.text).toMatch(/^Opened workspace w3 "tmp" \(tab w3:t1, pane w3:p1\), without focus/);
		expect(r.owned.find("w3")).toMatchObject({ kind: "opening", topology: "workspace", targetId: "w3" });
	});
});

describe("herdr_open: validaciones before de crear nada", () => {
	it("topology pane sin HERDR_PANE_ID → error; sin llamada de creación", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: undefined });
		await expect(r.open({ topology: "pane" })).rejects.toThrow(/^herdr-tools: herdr_open topology pane — HERDR_PANE_ID absent/);
		expect(calls(fake, "pane.split")).toEqual([]);
	});

	it("cwd inexistente → error; topología o direction fuera de lista → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.open({ cwd: "/no/existe/37" })).rejects.toThrow(/herdr_open cwd — does not exist/);
		await expect(r.open({ topology: "window" })).rejects.toThrow(/herdr_open topology — must be one of tab\|pane\|workspace/);
		await expect(r.open({ topology: "tab", direction: "down" })).rejects.toThrow(/herdr_open direction — only with topology pane/);
		expect(calls(fake, "tab.create")).toEqual([]);
	});
});

// NUT-235: a folder holds one workspace — the second workspace on one cwd is refused.
describe("herdr_open: one workspace per folder (NUT-235)", () => {
	it("topology workspace on a cwd a live workspace sits in → refused, nothing created, nothing owned; the error names the workspace and its label", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The sample's w2 "nyx" sits in /home/kx/dev/nyx; the trailing slash is normalized.
		await expect(r.open({ topology: "workspace", cwd: "/home/kx/dev/nyx/" })).rejects.toThrow(
			'herdr-tools: workspace for /home/kx/dev/nyx/ already exists: w2 "nyx" — launch a tab there (no topology) or close it first',
		);
		expect(calls(fake, "workspace.create")).toEqual([]);
		expect(r.owned.find("w3")).toBeUndefined();
		// A different cwd → created; a tab → never refused.
		const other = await r.open({ topology: "workspace", cwd: "/tmp", label: "t235" });
		expect(other.workspaceId).toBe("w3");
		const tab = await r.open({ topology: "tab", cwd: "/home/kx/dev/nyx" });
		expect(tab.workspaceId).toBe("w1");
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

// NUT-182: a creation that ran on herdr's side but answered a shape the client cannot parse — what it made is not left behind, unregistered and unnamed.
describe("herdr_open: a malformed creation reply (NUT-182)", () => {
	type Created = { result: Record<string, unknown> };
	const strip = (o: unknown, key: string): unknown => {
		if (!isRecord(o)) return o;
		const { [key]: _gone, ...rest } = o;
		return rest;
	};

	it("tab.create without its pane ids → the tab is closed by its id, nothing stays owned, and the error names what became of it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("tab.create", (_req, reply) => {
			const { result } = reply as unknown as Created;
			return { result: { ...result, root_pane: strip(strip(result.root_pane, "pane_id"), "workspace_id"), tab: strip(result.tab, "workspace_id") } };
		});
		await expect(r.open({ label: "nyx" })).rejects.toThrow(/^herdr-tools: herdr_open \(tab (w\d+:t\d+) "nyx", workspace w1\) — herdr tab\.create — malformed reply \(pane_id missing\): [\s\S]*; tab \1 "nyx" closed$/);
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: "w1:t2" }]);
		expect((await r.client.snapshot()).tabs.some((t) => t.tab_id === "w1:t2")).toBe(false);
		expect(r.owned.live()).toEqual([]);
	});

	it("pane.split without its pane id → nothing is closed by a guess, nothing is owned, and the error says it can't close it: what herdr answered, and where the pane went", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.answerOnce("pane.split", { result: { type: "pane_info", pane: { workspace_id: "w1", tab_id: "w1:t1" } } });
		await expect(r.open({ topology: "pane" })).rejects.toThrow(/^herdr-tools: herdr_open \(pane, a split of w1:p2\) — herdr pane\.split — malformed reply \(pane_id missing\): [\s\S]*; can't close it: the answer carried no pane_id, so it may still be in herdr — close it by hand: herdr_status \+ herdr_close with force:true$/);
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(r.owned.live()).toEqual([]);
		expect((await r.client.snapshot()).panes.filter((p) => p.tab_id === "w1:t1")).toHaveLength(2);
	});

	it("pane.split with a pane_id but no tab_id → the pane is closed by it, the record had no inner pane, nothing stays owned", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The pane exists in the fake (the creation ran); only its answer lacks the tab id.
		fake.after("pane.split", (_req, reply) => {
			const { result } = reply as unknown as Created;
			return { result: { ...result, pane: strip(result.pane, "tab_id") } };
		});
		await expect(r.open({ topology: "pane" })).rejects.toThrow(/^herdr-tools: herdr_open \(pane w1:p3, a split of w1:p2\) — herdr pane\.split — malformed reply \(tab_id missing\): [\s\S]*; pane w1:p3 closed$/);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
		expect(r.owned.live()).toEqual([]);
		// A tab whose reply carried no tab_id: the id is omitted, nothing is closed by a guess.
		fake.answerOnce("tab.create", { result: { type: "tab_created", tab: {}, root_pane: { pane_id: "w1:p8" } } });
		await expect(r.open({ label: "nyx" })).rejects.toThrow(/^herdr-tools: herdr_open \(tab "nyx", workspace w1\) — herdr tab\.create — malformed reply \(tab_id missing\): [\s\S]*; can't close it: the answer carried no tab_id, so it may still be in herdr — close it by hand: herdr_status \+ herdr_close with force:true$/);
		expect(r.owned.live()).toEqual([]);
	});

	it("workspace.create answering only its workspace → closed by that id; and when the close fails too, it stays this session's and the error says so", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("workspace.create", (_req, reply) => ({ result: { type: "workspace_created", workspace: (reply as unknown as Created).result.workspace } }));
		await expect(r.open({ topology: "workspace", label: "scratch" })).rejects.toThrow(/^herdr-tools: herdr_open \(workspace (w\d+) "scratch", cwd \/tmp\) — herdr workspace\.create — malformed reply \(expected workspace_created\.workspace \+ tab \+ root_pane\): [\s\S]*; workspace \1 "scratch" closed$/);
		expect(fake.requests.filter((q) => q.method === "workspace.close")).toHaveLength(1);
		expect(r.owned.live()).toEqual([]);

		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		await expect(r.open({ topology: "workspace", label: "scratch2" })).rejects.toThrow(/^herdr-tools: herdr_open \(workspace (w\d+) "scratch2", cwd \/tmp\) — herdr workspace\.create — malformed reply \(expected workspace_created\.workspace \+ tab \+ root_pane\): [\s\S]*; workspace \1 "scratch2" ALSO failed to close: herdr workspace\.close: internal_error — boom — it is still this session's; close it with herdr_close$/);
		expect(r.owned.live()).toMatchObject([{ topology: "workspace", label: "scratch2", status: "live" }]);
	});

	it("a tab whose close finds it gone already → «was already closed», nothing stays owned", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// Scripted, so the tab never exists in the fake: the close finds nothing left to close.
		fake.answerOnce("tab.create", { result: { type: "tab_created", tab: { tab_id: "w1:t9", label: "nyx" } } });
		await expect(r.open({ label: "nyx" })).rejects.toThrow(/^herdr-tools: herdr_open \(tab (w\d+:t\d+) "nyx", workspace w1\) — herdr tab\.create — malformed reply [\s\S]*; tab \1 "nyx" was already closed$/);
		expect(r.owned.live()).toEqual([]);
	});
});

describe("herdr_keys", () => {
	it("target = pane_id → pane.send_keys {pane_id, keys} con la sintaxis verificada (ctrl+c, no ctrl-c)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, {}, "/home/kx/dev/nyx");
		// NUT-193: the caller sits in w2:p1's cwd (rule 2 admits it).
		const text = await r.keys({ target: "w2:p1", keys: ["ctrl+c", "up", "enter"] });
		expect(calls(fake, "pane.send_keys")).toEqual([{ pane_id: "w2:p1", keys: ["ctrl+c", "up", "enter"] }]);
		expect(calls(fake, "agent.send_keys")).toEqual([]);
		expect(text).toBe("Keys sent to w2:p1: ctrl+c, up, enter");
	});

	it("target = nombre de agente → agent.send_keys {target, keys}", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, {}, "/home/kx/dev/pi-herdr");
		const text = await r.keys({ target: "alpha", keys: ["esc"] }); // NUT-193: alpha is in the caller's own cwd (w1:p2's), rule 2
		expect(calls(fake, "agent.send_keys")).toEqual([{ target: "alpha", keys: ["esc"] }]);
		expect(text).toBe("Keys sent to alpha: esc");
	});

	it("tecla inválida → error que lista la sintaxis válida, ANTES de llamar a herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.keys({ target: "w1:p2", keys: ["ctrl-c"] })).rejects.toThrow(/^herdr-tools: herdr_keys keys — "ctrl-c" is not a valid key — /);
		await expect(r.keys({ target: "w1:p2", keys: ["texto crudo"] })).rejects.toThrow(/herdr_keys keys — "texto crudo" is not a valid key/);
		await expect(r.keys({ target: "w1:p2", keys: ["<Esc>"] })).rejects.toThrow(/"\<Esc\>" is not a valid key/);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
		// What the error teaches: the verified grammar.
		const message = await messageOf(r.keys({ target: "w1:p2", keys: ["pageup"] }));
		expect(message).toMatch(/names: enter, return, esc, escape, tab, backspace, bs, space, up, down, left, right, minus, plus, comma, period, semicolon, slash, backslash, quote, f1\.\.f99/);
		expect(message).toMatch(/mod\+…\+base with mod ctrl\|control\|shift\|alt\|super\|meta\|cmd \(ctrl\+c, shift\+tab, alt\+x\)/);
		expect(message).toMatch(/no hyphens: ctrl-c is NOT valid, it is ctrl\+c/);
	});

	it("la gramática validada en cliente: nombres, f-teclas, un carácter, mod+base, C-c; no home/pageup/espacio", () => {
		for (const ok of ["enter", "ESCAPE", "f12", "h", "ñ", "+", "ctrl+c", "control+c", "C-c", "shift+tab", "ctrl+shift+enter", "alt+1", "ctrl+."]) {
			expect(validateKey(ok), ok).toBeUndefined();
		}
		for (const bad of ["ctrl-c", "pageup", "home", "hi", "a b", " ", "ctrl+", "ctrl+control", "ctrl+,", "M-x", "<Esc>"]) {
			expect(validateKey(bad), bad).toBeDefined();
		}
	});

	it("panel inexistente / agente desconocido → error que lista los panes y agents; el propio panel → error", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.keys({ target: "w9:p9", keys: ["enter"] })).rejects.toThrow(/^herdr-tools: herdr_keys target "w9:p9" — does not exist; panes without an agent: w1:p2; agents: /);
		await expect(r.keys({ target: "nobody", keys: ["enter"] })).rejects.toThrow(/herdr_keys target "nobody" — does not exist; panes without an agent: w1:p2; agents: /);
		await expect(r.keys({ target: "w1:p2", keys: ["enter"] })).rejects.toThrow(/herdr_keys target — it is your own pane \(w1:p2\): you do not send keys to yourself/);
		await expect(r.keys({ target: "w1:p2", keys: [] })).rejects.toThrow(/herdr_keys keys — empty/);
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
	it("un opening de esta sesión se cierra sin force por tab_id (entero) o por su pane_id (ese pane solo, NUT-150); idempotente después", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "tab", label: "build" });
		// By pane id: the pane alone — and herdr closes the tab it emptied (the fake says the same as the live server).
		expect(await r.close({ targets: [opened.paneId] })).toBe(`${opened.paneId} closed (pane of tab ${opened.tabId}) · tab ${opened.tabId} closed (it was left empty)`);
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: opened.paneId }]);
		expect(r.owned.find(opened.tabId)).toBeUndefined();
		// Idempotent: the second close finds nothing of this session and nothing in herdr.
		expect(await r.close({ targets: [opened.tabId] })).toMatch(/^w1:t2 does not exist — workspaces: /);
	});

	it("un run con keep se cierra sin force (pane.close)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		scriptSplitOutput(fake, "Listening");
		await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } });
		expect(await r.close({ targets: ["w1:p3"] })).toBe("w1:p3 closed (pane w1:p3)");
		expect(calls(fake, "pane.close")).toEqual([{ pane_id: "w1:p3" }]);
	});

	it("un panel ajeno sin force → se niega explicando qué hay vivo ahí (agente o shell); con force → se cierra", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await r.close({ targets: ["w1:p1"] })).toBe("w1:p1 NOT closed — this session did not create it (pane w1:p1) and something lives in there: alpha (w1:p1, pi, working); use force:true to close it anyway");
		expect(await r.close({ targets: ["w2:p2"] })).toBe("w2:p2 NOT closed — this session did not create it (pane w2:p2) and something lives in there: w2:p2 (claude, done, unnamed); use force:true to close it anyway");
		expect(await r.close({ targets: ["nyx"] })).toBe('nyx NOT closed — this session did not create it (workspace w2 "nyx") and something lives in there: beta (w2:p1, pi, idle), w2:p2 (claude, done, unnamed); use force:true to close it anyway');
		expect(await r.close({ targets: ["w1:p1", "nyx"], force: true })).toBe('w1:p1 closed (pane w1:p1)\nnyx closed (workspace w2)');
		expect(calls(fake, "workspace.close")).toEqual([{ workspace_id: "w2" }]);
		expect((await r.client.snapshot()).workspaces.map((w) => w.workspace_id)).toEqual(["w1"]);
	});

	it("el propio panel nunca se cierra (ni con force); un objetivo desconocido dice qué hay; un tab ajeno vacío sin agente también exige force", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await r.close({ targets: ["w1:p2"] })).toBe("w1:p2 NOT closed — it is your own pane: do not close yourself");
		expect(await r.close({ targets: ["w1:p2"], force: true })).toBe("w1:p2 NOT closed — it is your own pane: do not close yourself");
		expect(await r.close({ targets: ["nada-de-nada"] })).toMatch(/^nada-de-nada does not exist — workspaces: w1 "pi-herdr", w2 "nyx"; tabs: w1:t1, w2:t1; panes without an agent: w1:p2; agents: /);
		// A tab that contains this session's own pane is never closed either, force or not.
		expect(await r.close({ targets: ["w1:t1"], force: true })).toBe("w1:t1 NOT closed — it holds your own pane (w1:p2): close the other pane_ids one by one");
	});
});

describe("ronda 2 (#37 review)", () => {
	it("B1 close: un agente en un pane HERMANO de un tab opened by this session → sin force se niega nombrándolo; con force cierra el tab", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "tab", label: "build" });
		// Somebody started an agent in another pane of that tab (not the pane the opening created).
		await r.client.splitPane({ cwd: "/tmp", targetPaneId: opened.paneId });
		const snap = await r.client.snapshot();
		const sibling = snap.panes.find((p) => p.tab_id === opened.tabId && p.pane_id !== opened.paneId);
		if (!sibling) throw new Error("no sibling pane in the fake");
		fake.setSnapshot({ ...snap, agents: [...snap.agents, gamma(sibling.pane_id, opened.tabId)] });
		expect(await r.close({ targets: [opened.tabId] })).toBe("w1:t2 NOT closed — it is this session's but something lives in there: gamma (w1:p4, pi, idle); use force:true to close it anyway");
		expect(calls(fake, "tab.close")).toEqual([]);
		expect(await r.close({ targets: [opened.tabId], force: true })).toBe("w1:t2 closed (tab w1:t2)");
		expect(calls(fake, "tab.close")).toEqual([{ tab_id: opened.tabId }]);
	});

	it("B2 run: el panel propio (HERDR_PANE_ID) no recibe comandos — error before de teclear nada", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ command: "ls", pane: "w1:p2" })).rejects.toThrow(/^herdr-tools: herdr_run pane — it is your own pane \(w1:p2\): it takes no commands/);
		expect(calls(fake, "pane.send_text")).toEqual([]);
		expect(calls(fake, "pane.send_keys")).toEqual([]);
	});

	it("3 close: un opening-pane dentro del tab que contiene tu panel NO se cuela por el id del tab: el tab se niega (contiene tu panel); el pane sí se cierra por su id", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "pane" }); // split of w1:p2 → lives in w1:t1, this session's tab
		expect(opened.tabId).toBe("w1:t1");
		expect(await r.close({ targets: ["w1:t1"] })).toBe("w1:t1 NOT closed — it holds your own pane (w1:p2): close the other pane_ids one by one");
		expect(calls(fake, "pane.close")).toEqual([]);
		expect(await r.close({ targets: [opened.paneId] })).toBe("w1:p3 closed (pane w1:p3)");
	});

	it("4 keys: el nombre del propio agente (su pane es HERDR_PANE_ID) también se niega, sin llamar a herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: "w1:p1" }); // alpha's pane
		await expect(r.keys({ target: "alpha", keys: ["esc"] })).rejects.toThrow(/^herdr-tools: herdr_keys target — it is your own pane \(w1:p1, agent "alpha"\): you do not send keys to yourself/);
		expect(calls(fake, "agent.send_keys")).toEqual([]);
	});

	it("5 status: marca los panes sin agente abiertos por esta sesión (abierto / this session's run), y no los demás", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "tab", label: "build" }); // w1:p3
		scriptSplitOutput(fake, "Listening");
		await r.run({ command: "dev server", keep: true, waitOutput: { match: "Listening" } }); // w1:p4
		const text = await status(r.client, { lines: 0 }, { home: "/home/kx", owned: r.owned.live() });
		expect(text).toContain("○ w1:p3 (no agent) /tmp (opened by this session)");
		expect(text).toContain("○ w1:p4 (no agent) /tmp (this session's run)");
		expect(text).toContain("○ w1:p2 (no agent) ~/dev/pi-herdr\n");
	});
});

/** A named pi agent for the fake snapshot (alpha's record, renamed and moved). */
function gamma(paneId: string, tabId: string): AgentInfo {
	const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha");
	if (!alpha) throw new Error("sample snapshot has no alpha");
	return { ...alpha, name: "gamma", pane_id: paneId, tab_id: tabId, agent_status: "idle" };
}
