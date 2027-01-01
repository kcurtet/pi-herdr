/**
 * Messaging between two pi through the extension with herdr as the bus (#40, D27): identity, the
 * frame and the task's trailer, against the fake herdr, by intent (`send`, `ask`). The mailbox is
 * direct (#94): a receiver that cannot take the message is an error, never a queue.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, ASK_WIRE_TIMEOUT_MS, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import { ask, ASK_LINES, ASK_TIMEOUT_MAX_MS, ASK_TIMEOUT_MS, type AskEnv } from "../src/intents/ask.ts";
import { deliveryFileFor, DELIVERIES_KEPT, fileDeliveries, memoryDeliveries, type Deliveries } from "../src/session/deliveries.ts";
import { identityAddress, identityLabel, messageFrame, orchestratorIdentity, questionFrame } from "../src/intents/identity.ts";
import { send, type SendEnv } from "../src/intents/send.ts";
import type { AgentInfo, PaneInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
/** Polls `check` every 10 ms for up to 2 s (was tests/feed-harness.ts; the feed itself is gone since #65). */
async function waitUntil(check: () => boolean, what = "condition"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

let fake: FakeHerdr | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
});

/** This pi lives in `w1:p1` = `alpha` of the sample snapshot. */
const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

/** A receiver still launching (`launch_pending`, not `interactive_ready`): `agent.prompt` would answer `agent_not_ready`, typing nothing. */
function launching(snapshot: SessionSnapshot, paneId: string): SessionSnapshot {
	const patch = <T extends { pane_id: string; launch_pending?: boolean; interactive_ready?: boolean }>(a: T): T => (a.pane_id === paneId ? { ...a, launch_pending: true, interactive_ready: false } : a);
	return { ...snapshot, agents: snapshot.agents.map(patch) };
}

interface Rig {
	client: HerdrClient;
	env: Record<string, string | undefined>;
	/** NUT-191: this pi's cwd — the admission's rule (2) compares it with the receiver's. The default is beta's: this pi sits beside it. */
	cwd: string;
	/** NUT-191: the cache root the session files live under; undefined = no file anywhere (every agent is «by hand»). */
	cacheRoot: string | undefined;
	/** NUT-190: the caller pane's delivery ledger, shared by every call made with this rig. */
	deliveries?: Deliveries;
}

function rig(server: FakeHerdr, opts: { env?: Record<string, string | undefined>; cwd?: string; cacheRoot?: string } = {}): Rig {
	const env = { ...IN_HERDR, ...opts.env, HERDR_SOCKET_PATH: server.socketPath };
	return { client: createClient({ env }), env, cwd: opts.cwd ?? "/home/kx/dev/nyx", cacheRoot: opts.cacheRoot };
}

/** What `send` is given beyond the client: the environment and the admission's two sources (NUT-191). */
function sendDeps(r: Rig): SendEnv {
	return { env: r.env, cwd: r.cwd, cacheRoot: r.cacheRoot };
}

/** What `ask` is given beyond the client: the environment and the admission's two sources (NUT-192) — the same as `send`'s. */
function askDeps(r: Rig): AskEnv {
	return { env: r.env, cwd: r.cwd, cacheRoot: r.cacheRoot };
}


/** The `agent.prompt` requests the fake received, with the exact text typed. */
function prompts(server: FakeHerdr): { target: string; text: string; wait?: unknown }[] {
	return server.requests.filter((r) => r.method === "agent.prompt").map((r) => ({ target: String(r.params.target), text: String(r.params.text), wait: r.params.wait }));
}

function withStatus(snapshot: SessionSnapshot, paneId: string, status: AgentInfo["agent_status"]): SessionSnapshot {
	const patch = <T extends { pane_id: string; agent_status: AgentInfo["agent_status"] }>(a: T): T => (a.pane_id === paneId ? { ...a, agent_status: status } : a);
	return { ...snapshot, panes: snapshot.panes.map(patch), agents: snapshot.agents.map(patch) };
}

describe("identidad y trama (puras)", () => {
	it("orchestratorIdentity: el agente de HERDR_PANE_ID con su nombre; unnamed o fuera del snapshot se nombra `pane <id>` y se direcciona por el pane", () => {
		const named = orchestratorIdentity(sampleSnapshot(), IN_HERDR);
		expect(named).toEqual({ paneId: "w1:p1", name: "alpha" });
		expect(identityLabel(named)).toBe("alpha");
		expect(identityAddress(named)).toBe("alpha");
		const unnamed = orchestratorIdentity(sampleSnapshot(), { ...IN_HERDR, HERDR_PANE_ID: "w2:p2" });
		expect(unnamed).toEqual({ paneId: "w2:p2", name: undefined });
		expect(identityLabel(unnamed)).toBe("pane w2:p2");
		expect(identityAddress(unnamed)).toBe("w2:p2");
		expect(orchestratorIdentity(sampleSnapshot(), { ...IN_HERDR, HERDR_PANE_ID: "w9:p9" })).toEqual({ paneId: "w9:p9", name: undefined });
	});

	it("trama (§7): [Message from <sender> <pane>] y [Question from <sender> <pane> — answer briefly now; your answer is delivered to <sender>], seguidos del texto", () => {
		const alpha = { paneId: "w1:p1", name: "alpha" };
		expect(messageFrame(alpha, "para cuando")).toBe("[Message from alpha w1:p1] para cuando");
		expect(questionFrame(alpha, "¿2+2?")).toBe("[Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿2+2?");
		// Sin nombre el remitente YA es el pane: no se repite, y la respuesta se dirige al pane_id (lo que `to` acepta).
		const anon = { paneId: "w1:p1", name: undefined };
		expect(messageFrame(anon, "hola")).toBe("[Message from w1:p1] hola");
		expect(questionFrame(anon, "¿2+2?")).toBe("[Question from w1:p1 — answer briefly now; your answer is delivered to w1:p1] ¿2+2?");
	});
});

describe("herdr_send: the direct mailbox (D27)", () => {
	it("receptor idle → agent.prompt inmediato con la trama; respuesta `delivered — turno nuevo`", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const out = await send(r.client, { to: "beta", text: "para cuando" }, sendDeps(r));
		expect(prompts(server)).toEqual([{ target: "beta", text: "[Message from alpha w1:p1] para cuando", wait: undefined }]);
		expect(out).toEqual({ target: "beta", paneId: "w2:p1", sent: "[Message from alpha w1:p1] para cuando", text: "Sent to beta (w2:p1, idle): delivered — it processes it as a new turn." });
	});

	it("receptor working → agent.prompt ahora, como steering (sin espera, sin job)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setStatus("w2:p1", "working");
		const r = rig(server);
		const out = await send(r.client, { to: "beta", text: "sí, sigue" }, sendDeps(r));
		expect(prompts(server)).toEqual([{ target: "beta", text: "[Message from alpha w1:p1] sí, sigue", wait: undefined }]);
		expect(out.text).toBe("Sent to beta (w2:p1, working): delivered — enters as steering: it processes it when the tool call in course ends, within that same turn (watch out, verified live: it replaces the instruction that turn was still holding).");
	});

	it("receptor blocked → error de la llamada que dice su estado; nada tecleado, nada en cola", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setStatus("w2:p1", "blocked");
		const r = rig(server);
		const err = await send(r.client, { to: "beta", text: "apúrate" }, sendDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe(
			"herdr-tools: herdr_send to \"beta\" — beta (w2:p1, blocked) — is blocked (waiting for a human's approval or input); nothing typed (D27: no queue): retry later or tell a human",
		);
		expect(prompts(server)).toEqual([]);
	});

	it("receptor aún arrancando (launch_pending) → error que lo dice; nada tecleado", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setSnapshot(launching(sampleSnapshot(), "w2:p1"));
		const r = rig(server);
		const err = await send(r.client, { to: "beta", text: "hola" }, sendDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "beta" — beta \(w2:p1, idle\) — is starting \(does not take prompts yet\); nothing typed \(D27/);
		expect(prompts(server)).toEqual([]);
	});

	it("el estado cambia bajo la llamada (herdr responde agent_blocked al prompt) → error con el código, nada tecleado", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.failOnce("agent.prompt", { code: "agent_blocked", message: "blocked now" });
		const r = rig(server);
		const err = await send(r.client, { to: "beta", text: "va?" }, sendDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "beta" — beta \(w2:p1, idle\) — herdr typed nothing \(agent_blocked\); nothing typed \(D27/);
		expect(prompts(server).length).toBe(1);
	});

	it("un error de otra clase al prompt se propaga tal cual (no se disfraza de cola)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.failOnce("agent.prompt", { code: "socket_error", message: "boom" });
		const r = rig(server);
		const err = await send(r.client, { to: "beta", text: "va?" }, sendDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrMethodError);
	});

	it("to o text vacíos → error de validación before de preguntar a herdr", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		expect(((await send(r.client, { text: "x" }, sendDeps(r)).catch((e: unknown) => e)) as Error).message).toMatch(/^herdr-tools: herdr_send to — empty/);
		expect(((await send(r.client, { to: "beta", text: "  " }, sendDeps(r)).catch((e: unknown) => e)) as Error).message).toMatch(/^herdr-tools: herdr_send text — empty/);
		expect(server.requests.filter((q) => q.method === "agent.prompt")).toEqual([]);
	});
});

function paneAfterQuestion(echo: string, answer: string): string {
	return [" turno anterior", ` ${echo}`, ...answer.split("\n").map((l) => ` ${l}`), ` ${"─".repeat(80)}`, " ~/dev/nyx (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n");
}

const QUESTION = "[Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿Capital de Portugal?";

/** Waits until the fake received `count` requests of that method (an ask is in flight). */
async function requested(server: FakeHerdr, method: string, count = 1): Promise<void> {
	await waitUntil(() => server.requests.filter((r) => r.method === method).length >= count, method);
}

describe("herdr_ask", () => {
	it("constbefore con nombre: timeout y líneas por defecto", () => {
		expect(ASK_TIMEOUT_MS).toBe(120_000);
		expect(ASK_LINES).toBe(40);
	});

	it("receptor idle: agent.prompt CON wait (server-side) hasta idle|done|blocked; la respuesta es su turno limpio tras el eco de la pregunta", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "Lisboa") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "working");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(prompts(server)).toEqual([{ target: "beta", text: QUESTION, wait: { until: ["idle", "done", "blocked"], timeout_ms: ASK_TIMEOUT_MS } }]);
		expect(out).toMatchObject({ outcome: "answered", target: "beta", paneId: "w2:p1", state: "done" });
		expect(out.text).toBe("Answer from beta (w2:p1, done):\n\nLisboa");
	});

	it("el eco plegado por el ancho del pane se reconstruye: la respuesta empieza tras la última línea del eco", async () => {
		const wrapped = "[Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿Cuál es la capital de\n Portugal? Responde solo con la palabra.";
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(wrapped, "The user asks…\n Lisboa") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Cuál es la capital de Portugal? Responde solo con la palabra." }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out.text).toBe("Answer from beta (w2:p1, done):\n\nThe user asks…\n Lisboa"); // dedent, not trim: the continuation line keeps its extra indent
	});

	it("la respuesta conserva la indentación relativa de sus bloques de código (el mismo dedent que herdr_read): no se recorta línea a línea", async () => {
		const echo = "[Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿Cómo se escribe un bucle en Go?";
		const answer = "Así:\n\n    for i := range 10 {\n        fmt.Println(i)\n    }\n\nFin.";
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(echo, answer) });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Cómo se escribe un bucle en Go?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: true });
		expect(out.text).toBe(`Answer from beta (w2:p1, done):\n\n${answer}`);
	});

	it("sin eco de la pregunta en la lectura (el turno anterior acabó entre agent.get y agent.wait: la pregunta arrancó un turno que nadie esperó) → la salida lo dice con ⚠ y no lo vende como respuesta segura", async () => {
		const server = await startFakeHerdr();
		fake = server;
		// The pane only shows an OLD turn: the question's echo (and its answer) are not there yet.
		server.setReads({ ...server.reads(), "w2:p1": [" turno anterior", " VIEJO", ` ${"─".repeat(80)}`, " ~/dev/nyx (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n") });
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, askDeps(r));
		await requested(server, "agent.wait");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: false, answer: "turno anterior\nVIEJO" });
		expect(out.text).toBe(
			"⚠ beta (w2:p1, done): no echo of the question in its read — what follows may be the PREVIOUS turn, not the answer (the turn the question started may not have settled before this read; check it with herdr_read).\n\nturno anterior\nVIEJO",
		);
	});

	it("un eco de OTRA pregunta anterior tampoco cuenta: mismo ⚠", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion("[Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿Otra cosa?", "VIEJO") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: false, answer: "VIEJO" });
		expect(out.text).toMatch(/^⚠ beta \(w2:p1, done\): no echo of the question in its read — /);
	});

	it("el eco está pero no hay NADA tras él (visto en vivo una vez: la lectura a done no traía aún la respuesta) → ⚠ y no un `Respuesta de` vacío", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: true, answer: "" });
		expect(out.text).toBe(
			"⚠ beta (w2:p1, done): the question is in its read but there is nothing after its echo — its turn may not have finished painting when it was read: check it with herdr_read or ask again.",
		);
	});

	it("receptor working: la pregunta entra como steering (agent.prompt sin wait) y agent.wait {until, timeout} hasta su asentamiento", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "4") });
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, askDeps(r));
		await requested(server, "agent.wait");
		expect(prompts(server)).toEqual([{ target: "beta", text: QUESTION, wait: undefined }]);
		expect(server.requests.find((q) => q.method === "agent.wait")?.params).toEqual({ target: "beta", until: ["idle", "done", "blocked"], timeout_ms: 5_000 });
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", state: "done" });
		expect(out.text).toBe("Answer from beta (w2:p1, done):\n\n4");
	});

	it("receptor ya blocked → error inmediato (no se pregunta ni se encola) con sus últimas líneas", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		const err = await ask(r.client, { to: "beta", text: "¿?" }, askDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe("herdr-tools: herdr_ask to \"beta\" — is blocked (waiting for a human's approval or input): no question is asked or queued. Its last lines:\nlisto\nsin warnings");
		expect(prompts(server)).toEqual([]);
	});

	it("se bloquea mientras espera → resultado `blocked` con las últimas líneas", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿?" }, askDeps(r));
		await requested(server, "agent.wait");
		server.setStatus("w2:p1", "blocked");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "blocked", state: "blocked" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, blocked) is blocked — it did not answer: it waits for a human's approval or input in its pane. Its last lines:\n\nlisto\nsin warnings");
	});

	it("timeout: a `timeout` result with the current state and the last lines; another question to the same receiver is accepted", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const out = await ask(r.client, { to: "beta", text: "tarda", timeoutMs: 60 }, askDeps(r));
		expect(out).toMatchObject({ outcome: "timeout", state: "working" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, working) did not settle within 60 ms (current state: working). Its last lines:\n\nlisto\nsin warnings\n\nThe question stays in its turn.");
		const again = ask(r.client, { to: "beta", text: "otra", timeoutMs: 60 }, askDeps(r));
		await expect(again).resolves.toMatchObject({ outcome: "timeout" });
	});

	it("two questions to the same receiver (by name and by pane_id) are both accepted: the one-in-flight guard was dropped in #63", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const first = ask(r.client, { to: "beta", text: "uno", timeoutMs: 5_000 }, askDeps(r));
		await requested(server, "agent.wait");
		const second = ask(r.client, { to: "w2:p1", text: "dos", timeoutMs: 5_000 }, askDeps(r));
		await requested(server, "agent.wait", 2);
		expect(prompts(server)).toHaveLength(2);
		server.setStatus("w2:p1", "done");
		await expect(first).resolves.toMatchObject({ outcome: "answered" });
		await expect(second).resolves.toMatchObject({ outcome: "answered" });
	});

	it("timeoutMs en el límite (ASK_TIMEOUT_MAX_MS) se acepta y viaja tal cual: el hilo de herdr_ask vive más que esa espera, así que a quien corta es el `timeout` del servidor (el resultado `timeout`), nunca el transporte", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "al límite", timeoutMs: ASK_TIMEOUT_MAX_MS }, askDeps(r));
		await requested(server, "agent.wait");
		expect(server.requests.find((q) => q.method === "agent.wait")?.params).toEqual({ target: "beta", until: ["idle", "done", "blocked"], timeout_ms: 300_000 });
		expect(ASK_WIRE_TIMEOUT_MS).toBeGreaterThan(ASK_TIMEOUT_MAX_MS);
		server.setStatus("w2:p1", "done");
		await expect(pending).resolves.toMatchObject({ outcome: "answered" });
	});

	it("timeoutMs fuera de rango o lines < 1 → error de validación sin tocar herdr", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const err = await ask(r.client, { to: "beta", text: "x", timeoutMs: 300_001 }, askDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask timeoutMs — must be an integer between 1 and 300000/);
		for (const lines of [-1, 0, 1.5]) {
			const bad = await ask(r.client, { to: "beta", text: "x", lines }, askDeps(r)).catch((e: unknown) => e);
			expect(bad).toBeInstanceOf(HerdrToolsError);
			expect((bad as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask lines — must be an integer ≥ 1 /);
		}
		expect(prompts(server)).toEqual([]);
	});
});

describe("errores de mensajería", () => {
	it("un receptor que does not exist → error que lista los agents disponibles", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const err = await send(r.client, { to: "nadie", text: "hola" }, sendDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "nadie" — does not exist; agents: alpha \(w1:p1, pi, working\), beta \(w2:p1, pi, idle\), w2:p2 \(claude, done, unnamed\)/);
		const err2 = await ask(r.client, { to: "nadie", text: "¿?" }, askDeps(r)).catch((e: unknown) => e);
		expect(err2).toBeInstanceOf(HerdrToolsError);
		expect((err2 as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask to "nadie" — does not exist; agents: /);
	});
});

// ---- NUT-191: who may reach whom — the admission question, asked by herdr_send before anything is typed ----

/** `orch` (w5Q:p1, the launching session, in /home/kx/dev/main), `gamma` (w3:p1, what it launched, in /home/kx/dev/gamma) and `reviewer` (w7B:p1, a third session) seated in the sample tree. */
function seated(
	snapshot: SessionSnapshot,
	agents: { name: string; paneId: string; cwd: string; kind?: string; status?: AgentInfo["agent_status"] }[],
): SessionSnapshot {
	const pane = (a: { paneId: string; cwd: string; kind?: string; status?: AgentInfo["agent_status"] }): PaneInfo => ({
		pane_id: a.paneId,
		terminal_id: `term_${a.paneId}`,
		workspace_id: a.paneId.split(":")[0]!,
		tab_id: `${a.paneId.split(":")[0]}:t1`,
		focused: false,
		cwd: a.cwd,
		agent: a.kind ?? "pi",
		terminal_title: `${a.kind ?? "pi"} - ${a.cwd.split("/").pop() ?? ""}`,
		terminal_title_stripped: `${a.kind ?? "pi"} - ${a.cwd.split("/").pop() ?? ""}`,
		agent_status: a.status ?? "idle",
		revision: 3,
	});
	return {
		...snapshot,
		panes: [...snapshot.panes, ...agents.map(pane)],
		agents: [
			...snapshot.agents,
			...agents.map((a): AgentInfo => {
				const { name, ...rest } = a;
				const info: AgentInfo = { ...pane(rest), name, state_change_seq: 1 };
				return info;
			}),
		],
	};
}
const ORCH = { name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/main" };
const GAMMA = { name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" };
const REVIEWER = { name: "reviewer", paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" };
/** The sample tree plus orch and gamma (the reviewer only where a test seats it). */
const gammaTree = (withOrch = true): SessionSnapshot => seated(sampleSnapshot(), [...(withOrch ? [ORCH] : []), GAMMA]);

/** A temporary cache root whose only session file is `pane`'s, holding `gamma`'s launch record. */
const caches: string[] = [];
afterEach(() => {
	for (const dir of caches.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function cacheWithGammaLaunchedBy(pane: string): string {
	const root = mkdtempSync(join(tmpdir(), "herdr-admission-send-"));
	caches.push(root);
	mkdirSync(join(root, "herdr-tools", "launches"), { recursive: true });
	writeFileSync(
		join(root, "herdr-tools", "launches", `${pane}.json`),
		JSON.stringify({ version: 1, records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: GAMMA.cwd, createdAt: 1, status: "live" }], openings: [] }),
	);
	return root;
}
/** What a refusal must leave behind: no `agent.get`, no `agent.prompt` — nothing was typed, nothing was asked of the receiver. */
const touched = (server: FakeHerdr): string[] => server.requests.filter((r) => r.method === "agent.get" || r.method === "agent.prompt").map((r) => r.method);
/** A third session: pane w7B:p1 in another cwd, neither gamma's launcher nor seated with it. */
const STRANGER = { env: { HERDR_PANE_ID: "w7B:p1" }, cwd: "/home/kx/dev/other" };

describe("herdr_ask asks who may reach whom before anything is typed (NUT-192, spec NUT-61)", () => {
	it("the record in another session's file, a third session in another cwd → the refusal is the ask's answer at once: no agent.get, no prompt, no wait, no turn on the other side", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const r = rig(server, { ...STRANGER, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await ask(r.client, { to: "gamma", text: "¿sigues ahí?" }, askDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_ask to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator');
		expect(touched(server)).toEqual([]);
		expect(server.requests.filter((r2) => r2.method === "agent.wait")).toEqual([]);
		expect(prompts(server)).toEqual([]);
	});

	it("a record whose session has no live agent in the tree → `which is gone; ask the user` at once, nothing typed, no wait (the snapshot ask hands to mayReach decides it)", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree(false) });
		fake = server;
		const r = rig(server, { ...STRANGER, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await ask(r.client, { to: "gamma", text: "¿?" }, askDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_ask to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1, which is gone; ask the user');
		expect(touched(server)).toEqual([]);
		expect(server.requests.filter((r2) => r2.method === "agent.wait")).toEqual([]);
	});

	it("the session that launched it asks, seated elsewhere → the question is delivered as today and the answer returns (today's pins)", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const question = "[Question from orch w5Q:p1 — answer briefly now; your answer is delivered to orch] ¿Capital de Portugal?";
		server.setReads({ ...server.reads(), "w3:p1": paneAfterQuestion(question, "Lisboa") });
		const r = rig(server, { env: { HERDR_PANE_ID: "w5Q:p1" }, cwd: ORCH.cwd, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const pending = ask(r.client, { to: "gamma", text: "¿Capital de Portugal?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w3:p1", "working");
		server.setStatus("w3:p1", "done");
		const out = await pending;
		expect(prompts(server)).toEqual([{ target: "gamma", text: question, wait: { until: ["idle", "done", "blocked"], timeout_ms: ASK_TIMEOUT_MS } }]);
		expect(out).toMatchObject({ outcome: "answered", target: "gamma", paneId: "w3:p1", state: "done" });
		expect(out.text).toBe("Answer from gamma (w3:p1, done):\n\nLisboa");
	});

	it("rule (3): a launched agent asks its launcher (NUT-242) — the caller's record in the target's file, the question is typed into the launcher's pane and the answer returns", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		// gamma's own file holds nothing; orch's file holds gamma — gamma reaches orch by that alone (its cwd is the worktree-like `/home/kx/dev/gamma`, not orch's).
		const root = mkdtempSync(join(tmpdir(), "herdr-admission-ask3-"));
		caches.push(root);
		mkdirSync(join(root, "herdr-tools", "launches"), { recursive: true });
		writeFileSync(join(root, "herdr-tools", "launches", "w5Q:p1.json"), JSON.stringify({ version: 1, records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: GAMMA.cwd, createdAt: 1, status: "gone" }], openings: [] }));
		const question = "[Question from gamma w3:p1 — answer briefly now; your answer is delivered to gamma] ¿Sigo con el plan?";
		server.setReads({ ...server.reads(), "w5Q:p1": paneAfterQuestion(question, "Sí") });
		const r = rig(server, { env: { HERDR_PANE_ID: "w3:p1" }, cwd: GAMMA.cwd, cacheRoot: root });
		const pending = ask(r.client, { to: "orch", text: "¿Sigo con el plan?" }, askDeps(r));
		await requested(server, "agent.prompt");
		server.setStatus("w5Q:p1", "working");
		server.setStatus("w5Q:p1", "done");
		const out = await pending;
		expect(prompts(server)).toEqual([{ target: "orch", text: question, wait: { until: ["idle", "done", "blocked"], timeout_ms: ASK_TIMEOUT_MS } }]);
		expect(out).toMatchObject({ outcome: "answered", target: "orch", paneId: "w5Q:p1", state: "done" });
		expect(out.text).toBe("Answer from orch (w5Q:p1, done):\n\nSí");
	});

	it("a session without HERDR_PANE_ID asks anything → the refusal for the target's owner, nothing typed (even seated in its cwd)", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const stranger = rig(server, { env: { HERDR_PANE_ID: undefined }, cwd: GAMMA.cwd, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await ask(stranger.client, { to: "gamma", text: "¿?" }, askDeps(stranger)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_ask to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator');
		// Without any record: «launched by hand».
		const byHand = rig(server, { env: { HERDR_PANE_ID: "" }, cwd: GAMMA.cwd });
		expect(((await ask(byHand.client, { to: "gamma", text: "¿?" }, askDeps(byHand)).catch((e: unknown) => e)) as Error).message).toBe('herdr-tools: herdr_ask to "gamma" — NOT admitted — gamma (w3:p1) was launched by hand; ask the user');
		expect(touched(server)).toEqual([]);
	});
});

describe("herdr_send asks who may reach whom (NUT-191, spec NUT-61)", () => {
	it("the record in another session's file, a third session in another cwd → nothing typed, the refusal names that session's pane", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const r = rig(server, { ...STRANGER, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await send(r.client, { to: "gamma", text: "hola" }, sendDeps(r)).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_send to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator');
		// By pane id too: the same target, the same line.
		expect(((await send(r.client, { to: "w3:p1", text: "hola" }, sendDeps(r)).catch((e: unknown) => e)) as Error).message).toBe('herdr-tools: herdr_send to "w3:p1" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator');
		expect(touched(server)).toEqual([]);
		expect(prompts(server)).toEqual([]);
	});

	it("the session that launched it sends → delivered as today, with its own frame", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const r = rig(server, { env: { HERDR_PANE_ID: "w5Q:p1" }, cwd: ORCH.cwd, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const out = await send(r.client, { to: "gamma", text: "sigue" }, sendDeps(r));
		expect(out).toEqual({ target: "gamma", paneId: "w3:p1", sent: "[Message from orch w5Q:p1] sigue", text: "Sent to gamma (w3:p1, idle): delivered — it processes it as a new turn." });
		expect(prompts(server)).toEqual([{ target: "gamma", text: "[Message from orch w5Q:p1] sigue", wait: undefined }]);
	});

	it("two agents seated in the same cwd (a builder and its reviewer, NUT-178) → delivered, either way, with no record anywhere", async () => {
		const server = await startFakeHerdr({ snapshot: seated(sampleSnapshot(), [GAMMA, REVIEWER]) });
		fake = server;
		// The reviewer (w7B:p1, in gamma's cwd) → gamma: no file holds gamma, the cwd admits it.
		const reviewer = rig(server, { env: { HERDR_PANE_ID: "w7B:p1" }, cwd: GAMMA.cwd });
		expect((await send(reviewer.client, { to: "gamma", text: "tu test falla" }, sendDeps(reviewer))).text).toBe("Sent to gamma (w3:p1, idle): delivered — it processes it as a new turn.");
		// And gamma → the reviewer: the cwd again, the other way round.
		const gamma = rig(server, { env: { HERDR_PANE_ID: "w3:p1" }, cwd: GAMMA.cwd });
		expect((await send(gamma.client, { to: "reviewer", text: "arreglado" }, sendDeps(gamma))).text).toBe("Sent to reviewer (w7B:p1, idle): delivered — it processes it as a new turn.");
		expect(prompts(server)).toEqual([
			{ target: "gamma", text: "[Message from reviewer w7B:p1] tu test falla", wait: undefined },
			{ target: "reviewer", text: "[Message from gamma w3:p1] arreglado", wait: undefined },
		]);
	});

	it("an agent typed by hand (no record anywhere) and a session in another cwd → `launched by hand; ask the user`, nothing typed", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree(false) });
		fake = server;
		const r = rig(server, { ...STRANGER });
		const err = await send(r.client, { to: "gamma", text: "hola" }, sendDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_send to "gamma" — NOT admitted — gamma (w3:p1) was launched by hand; ask the user');
		// beta of the sample tree is in the same case from a pi that sits elsewhere.
		const elsewhere = rig(server, { env: { HERDR_PANE_ID: "w1:p1" }, cwd: "/home/kx/dev/pi-herdr" });
		expect(((await send(elsewhere.client, { to: "beta", text: "hola" }, sendDeps(elsewhere)).catch((e: unknown) => e)) as Error).message).toBe('herdr-tools: herdr_send to "beta" — NOT admitted — beta (w2:p1) was launched by hand; ask the user');
		expect(touched(server)).toEqual([]);
	});

	it("a record whose session has no live agent in the tree → `which is gone; ask the user`", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree(false) });
		fake = server;
		const r = rig(server, { ...STRANGER, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await send(r.client, { to: "gamma", text: "hola" }, sendDeps(r)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_send to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1, which is gone; ask the user');
		expect(touched(server)).toEqual([]);
	});

	it("a session without HERDR_PANE_ID has no file: nothing is admitted to it — not even seated in the target's cwd — and the refusal is the one for the target's owner", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		// Rule (2) would admit it (same cwd as gamma): without a pane it does not.
		const stranger = rig(server, { env: { HERDR_PANE_ID: undefined }, cwd: GAMMA.cwd, cacheRoot: cacheWithGammaLaunchedBy("w5Q:p1") });
		const err = await send(stranger.client, { to: "gamma", text: "hola" }, sendDeps(stranger)).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toBe('herdr-tools: herdr_send to "gamma" — NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator');
		// Without any record: «launched by hand».
		const byHand = rig(server, { env: { HERDR_PANE_ID: "" }, cwd: GAMMA.cwd });
		expect(((await send(byHand.client, { to: "gamma", text: "hola" }, sendDeps(byHand)).catch((e: unknown) => e)) as Error).message).toBe('herdr-tools: herdr_send to "gamma" — NOT admitted — gamma (w3:p1) was launched by hand; ask the user');
		expect(touched(server)).toEqual([]);
	});

	it("the answer is read live: the same caller, refused while the record sits in another file, is admitted once its own file holds the target", async () => {
		const server = await startFakeHerdr({ snapshot: gammaTree() });
		fake = server;
		const root = mkdtempSync(join(tmpdir(), "herdr-admission-live-"));
		caches.push(root);
		const r = rig(server, { env: { HERDR_PANE_ID: "w5Q:p1" }, cwd: ORCH.cwd, cacheRoot: root });
		// No file yet: gamma is «by hand».
		expect(((await send(r.client, { to: "gamma", text: "hola" }, sendDeps(r)).catch((e: unknown) => e)) as Error).message).toMatch(/NOT admitted — gamma \(w3:p1\) was launched by hand; ask the user$/);
		// The launch's record lands under this session's pane: the next call is admitted, nothing restarted.
		mkdirSync(join(root, "herdr-tools", "launches"), { recursive: true });
		writeFileSync(join(root, "herdr-tools", "launches", "w5Q:p1.json"), JSON.stringify({ version: 1, records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: GAMMA.cwd, createdAt: 1, status: "live" }], openings: [] }));
		expect((await send(r.client, { to: "gamma", text: "hola" }, sendDeps(r))).text).toBe("Sent to gamma (w3:p1, idle): delivered — it processes it as a new turn.");
	});
});

// ---- NUT-190: an idempotent requestId — a repeated call is delivered once

describe("requestId: a repeated herdr_send / herdr_ask is delivered once (NUT-190)", () => {
	/** What a call is given beyond the client: the rig's, its delivery ledger included (one per rig, as one per session). */
	function deps(r: Rig): SendEnv & AskEnv {
		return { env: r.env, cwd: r.cwd, cacheRoot: r.cacheRoot, deliveries: r.deliveries };
	}
	/** A rig whose caller pane keeps its ledger in the file `root` holds for `pane`. */
	function filed(server: FakeHerdr, root: string, pane: string): Rig {
		const r = rig(server, { cacheRoot: root, env: { HERDR_PANE_ID: pane } });
		return { ...r, deliveries: fileDeliveries(deliveryFileFor(root, pane)!) };
	}

	it("herdr_send: the same requestId twice → typed once; the second answer says duplicate with the time of the first delivery", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		const first = await send(r.client, { to: "beta", text: "para cuando", requestId: "ask-1" }, d);
		expect(first).toMatchObject({ delivery: "delivered" });
		expect(first.text).not.toMatch(/duplicate/);
		const again = await send(r.client, { to: "beta", text: "para cuando", requestId: "ask-1" }, d);
		expect(prompts(server)).toHaveLength(1);
		expect(again).toMatchObject({ delivery: "duplicate", paneId: "w2:p1" });
		expect(again.text).toMatch(/duplicate/);
		expect(again.deliveredAt).toBe(first.deliveredAt);
		expect(Number.isNaN(Date.parse(again.deliveredAt!))).toBe(false);
	});

	it("herdr_ask: the same requestId twice → the question is typed once; the second call answers duplicate at once and never waits", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		const first = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", requestId: "q-1" }, d);
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		expect(await first).toMatchObject({ outcome: "answered", delivery: "delivered" });
		const again = await ask(r.client, { to: "beta", text: "¿Capital de Portugal?", requestId: "q-1", timeoutMs: 60 }, d);
		expect(again).toMatchObject({ outcome: "duplicate", delivery: "duplicate" });
		expect(again.text).toMatch(/duplicate/);
		expect(prompts(server)).toHaveLength(1);
		// At once: the duplicate asks herdr nothing beyond the tree (no agent.get, no read, no wait).
		const before = server.requests.filter((q) => q.method !== "session.snapshot").length;
		await ask(r.client, { to: "beta", text: "¿Capital de Portugal?", requestId: "q-1" }, d);
		expect(server.requests.filter((q) => q.method !== "session.snapshot").length).toBe(before);
	});

	it("a fresh requestId → delivered, typed once; and without one → today's behaviour, no `delivery` in the result", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		await send(r.client, { to: "beta", text: "uno", requestId: "a" }, d);
		await send(r.client, { to: "beta", text: "dos", requestId: "b" }, d);
		const plain = await send(r.client, { to: "beta", text: "tres" }, d);
		const plain2 = await send(r.client, { to: "beta", text: "tres" }, d);
		expect(prompts(server)).toHaveLength(4);
		expect(plain).not.toHaveProperty("delivery");
		expect(plain2).not.toHaveProperty("delivery");
	});

	it("the ledger is the caller pane's file: a new instance (a reloaded session) with the same cache root answers duplicate too", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const root = mkdtempSync(join(tmpdir(), "herdr-deliveries-"));
		caches.push(root);
		const r = filed(server, root, "w1:p1");
		await send(r.client, { to: "beta", text: "hola", requestId: "r-1" }, deps(r));
		// The next instance in the same pane: a new ledger over the same file.
		const reloaded = { ...r, deliveries: fileDeliveries(deliveryFileFor(root, "w1:p1")!) };
		const again = await send(r.client, { to: "beta", text: "hola", requestId: "r-1" }, deps(reloaded));
		expect(again.delivery).toBe("duplicate");
		// Another caller pane has its own file: the same id is fresh there.
		const elsewhere = await send(filed(server, root, "w7:p2").client, { to: "beta", text: "hola", requestId: "r-1" }, deps(filed(server, root, "w7:p2")));
		expect(elsewhere.delivery).toBe("delivered");
		expect(prompts(server)).toHaveLength(2);
	});

	it("the ledger keeps the last DELIVERIES_KEPT ids per caller pane: an older one is delivered again", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		await send(r.client, { to: "beta", text: "viejo", requestId: "old" }, d);
		for (let i = 0; i < DELIVERIES_KEPT; i++) await send(r.client, { to: "beta", text: "lleno", requestId: `fill-${i}` }, d);
		const out = await send(r.client, { to: "beta", text: "viejo", requestId: "old" }, d);
		expect(out.delivery).toBe("delivered");
	});

	it("a prompt that was not typed (the receiver got blocked under the call) leaves the id free: the retry is delivered", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		server.failOnce("agent.prompt", { code: "agent_blocked", message: "blocked now" });
		await expect(send(r.client, { to: "beta", text: "va?", requestId: "retry" }, d)).rejects.toThrow();
		const out = await send(r.client, { to: "beta", text: "va?", requestId: "retry" }, d);
		expect(out.delivery).toBe("delivered");
	});

	it("a failure AFTER the prompt typed keeps the claim: the retry is duplicate, nothing typed twice — herdr_ask's wait failing on a working receiver, herdr_send's prompt failing with another code", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setStatus("w2:p1", "working");
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		// The question entered as steering (typed), then the wait failed by a code that is not "no answer".
		server.failOnce("agent.wait", { code: "agent_not_found", message: "gone under the wait" });
		await expect(ask(r.client, { to: "beta", text: "¿?", requestId: "q-after" }, d)).rejects.toThrow();
		await expect(ask(r.client, { to: "beta", text: "¿?", requestId: "q-after" }, d)).resolves.toMatchObject({ outcome: "duplicate" });
		// A message typed whose call then failed on the wire (the reply lost, a transport error).
		server.failOnce("agent.prompt", { code: "socket_error", message: "boom" });
		await expect(send(r.client, { to: "beta", text: "va?", requestId: "m-after" }, d)).rejects.toThrow();
		await expect(send(r.client, { to: "beta", text: "va?", requestId: "m-after" }, d)).resolves.toMatchObject({ delivery: "duplicate" });
		expect(prompts(server)).toHaveLength(2);
	});

	it("not_found: with a requestId a target that is gone answers so, nothing typed; an empty requestId is refused before herdr is asked for the tree", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		r.deliveries = memoryDeliveries();
		const d = deps(r);
		const err = await send(r.client, { to: "nadie", text: "hola", requestId: "n" }, d).catch((e: unknown) => e);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "nadie" — not_found: does not exist; agents: /);
		const err2 = await ask(r.client, { to: "nadie", text: "¿?", requestId: "n" }, d).catch((e: unknown) => e);
		expect((err2 as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask to "nadie" — not_found: does not exist; agents: /);
		expect(((await send(r.client, { to: "beta", text: "x", requestId: "  " }, d).catch((e: unknown) => e)) as Error).message).toMatch(/^herdr-tools: herdr_send requestId — empty/);
		expect(prompts(server)).toEqual([]);
	});
});
