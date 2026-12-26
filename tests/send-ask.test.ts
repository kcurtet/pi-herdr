/**
 * #40 — mensajería entre dos pi con la extensión usando herdr como bus (spec §7), identidad y
 * trailer del encargo (§5.5). Contra el fake herdr, por intención (`send`, `ask`) y por ciclo de
 * vida (la cola por receptor y la gracia del interrupt viven en el lifecycle).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import { ask, ASK_LINES, ASK_TIMEOUT_MS } from "../src/intents/ask.ts";
import { dispatch } from "../src/intents/dispatch.ts";
import { identityAddress, identityLabel, messageFrame, orchestratorIdentity, questionFrame, taskTrailer } from "../src/intents/identity.ts";
import { send } from "../src/intents/send.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { gitRunner } from "../src/lifecycle/git.ts";
import { createSetupRunner } from "../src/lifecycle/setup.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import type { AgentInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { setTimeout as delay } from "node:timers/promises";
void delay;

let fake: FakeHerdr | undefined;
const feeds: InvalidationFeed[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
	for (const feed of feeds.splice(0)) feed.stop();
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** This pi lives in `w1:p1` = `alpha` of the sample snapshot. */
const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

interface Rig {
	client: HerdrClient;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	notes: LifecycleNotification[];
	/** Turn-less notices (queue delivered…): what index.ts shows without starting a turn. */
	notices: string[];
	env: Record<string, string | undefined>;
	/** The subscription is up: pushes reach the lifecycle from now on. */
	ready: Promise<void>;
	/** `herdr_dispatch` with this rig's registry/lifecycle; `selfExtension` is a real file (the child gets the tools → the trailer). */
	runDispatch(args: Record<string, unknown>): ReturnType<typeof dispatch>;
	/** Lets the debounced signal become a snapshot read, then awaits that read: no fixed sleep. */
	settled(): Promise<void>;
}

/** A pi agent dir per rig with no config and no state integration, and this extension's entry pointing at a real file. */
function tmpAgentDir(): { agentDir: string; selfExtension: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr-send-ask-"));
	tmpDirs.push(base);
	const selfExtension = join(base, "self", "index.ts");
	mkdirSync(join(base, "self"));
	writeFileSync(selfExtension, "export default function () {}\n");
	return { agentDir: join(base, "agent"), selfExtension };
}

function rig(server: FakeHerdr, opts: { env?: Record<string, string | undefined>; now?: () => number } = {}): Rig {
	const env = { ...IN_HERDR, ...opts.env, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const notices: string[] = [];
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), onNotice: (c) => notices.push(c), settleLines: 20, onWatchedChanged: () => feed.refresh(), ...(opts.now ? { now: opts.now } : {}) });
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
	const started = feed.start();
	const pi = tmpAgentDir();
	const setup = createSetupRunner({ client });
	return {
		client,
		registry,
		lifecycle,
		notes,
		notices,
		env,
		ready: started,
		runDispatch: (args) => dispatch(client, args, { env, cwd: "/tmp", registry, lifecycle, feed, setup, git: gitRunner, cleanup: async () => ({ removed: false, notes: [] }), ...pi }),
		async settled() {
			await started;
			await new Promise((r) => setTimeout(r, 15)); // debounceMs is 10
			while (pending) {
				const current = pending;
				pending = undefined;
				await current;
			}
		},
	};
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
	it("orchestratorIdentity: el agente de HERDR_PANE_ID con su nombre; sin nombre o fuera del snapshot se nombra `pane <id>` y se direcciona por el pane", () => {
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

	it("trama (§7): [Mensaje de <remitente> <pane>] y [Pregunta de <remitente> <pane> — responde brevemente ahora; tu respuesta se entrega a <remitente>], seguidos del texto", () => {
		const alpha = { paneId: "w1:p1", name: "alpha" };
		expect(messageFrame(alpha, "para cuando")).toBe("[Mensaje de alpha w1:p1] para cuando");
		expect(questionFrame(alpha, "¿2+2?")).toBe("[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿2+2?");
		// Sin nombre el remitente YA es el pane: no se repite, y la respuesta se dirige al pane_id (lo que `to` acepta).
		const anon = { paneId: "w1:p1", name: undefined };
		expect(messageFrame(anon, "hola")).toBe("[Mensaje de w1:p1] hola");
		expect(questionFrame(anon, "¿2+2?")).toBe("[Pregunta de w1:p1 — responde brevemente ahora; tu respuesta se entrega a w1:p1] ¿2+2?");
	});

	it("trailer del encargo (§5.5), tal cual, nombrando al orquestador por su nombre o por su pane", () => {
		expect(taskTrailer({ paneId: "w1:p1", name: "alpha" })).toBe(
			"---\n[herdr] Orquestador: alpha. Para preguntarle algo sin bloquear a un humano: herdr_ask({to: \"alpha\"}). Para informar sin esperar respuesta: herdr_send({to: \"alpha\"}).",
		);
		expect(taskTrailer({ paneId: "w1:p1", name: undefined })).toBe(
			"---\n[herdr] Orquestador: pane w1:p1. Para preguntarle algo sin bloquear a un humano: herdr_ask({to: \"w1:p1\"}). Para informar sin esperar respuesta: herdr_send({to: \"w1:p1\"}).",
		);
	});
});

describe("herdr_dispatch: trailer del encargo", () => {
	it("el encargo despachado termina con el trailer que nombra al orquestador (alpha, el agente de HERDR_PANE_ID)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.runDispatch({ task: "responde solo OK" });
		const prompt = prompts(server).at(-1);
		expect(prompt?.text).toBe(`responde solo OK\n\n${taskTrailer({ paneId: "w1:p1", name: "alpha" })}`);
	});

	it("sin nombre el trailer dirige al pane; con extensions:true (herencia nativa, sin inyección) o kind ≠ pi el hijo no lleva la extensión: sin trailer", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server, { env: { HERDR_PANE_ID: "w2:p2" } });
		await r.runDispatch({ task: "uno", name: "t-uno" });
		await r.runDispatch({ task: "dos", name: "t-dos", extensions: true });
		await r.runDispatch({ task: "tres", name: "t-tres", kind: "claude" });
		expect(prompts(server).map((p) => p.text)).toEqual([`uno\n\n${taskTrailer({ paneId: "w2:p2", name: undefined })}`, "dos", "tres"]);
	});
});

describe("herdr_send", () => {
	it("receptor idle → agent.prompt inmediato con la trama; respuesta `delivered`", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const out = await send(r.client, { to: "beta", text: "para cuando" }, { env: r.env, lifecycle: r.lifecycle });
		expect(prompts(server)).toEqual([{ target: "beta", text: "[Mensaje de alpha w1:p1] para cuando", wait: undefined }]);
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, idle): entregado — lo procesa como turno nuevo. ⚠ beta no está vigilado por esta sesión: no recibirás eventos de él (herdr_watch para recibir su settled/blocked).",
		);
		expect(out).toMatchObject({ outcome: "delivered", target: "beta", paneId: "w2:p1" });
	});
});

describe("herdr_send: cola por receptor", () => {
	it("receptor blocked → nada se teclea, respuesta `queued`; al pasar a working (push de pane.agent_status_changed) la cola se entrega con agent.prompt y se avisa", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([{ watch: { paneId: "w2:p1", agent: "beta", label: "beta", keep: true }, initial: "idle" }]);
		await r.settled(); // the watch is subscribed (its status subscription) before the pane changes
		server.setStatus("w2:p1", "blocked");
		const out = await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, lifecycle: r.lifecycle });
		expect(out.text).toBe("Enviado a beta (w2:p1, blocked): en cola — está blocked (espera aprobación o input de un humano); se entrega en cuanto pase a idle|working.");
		expect(out.outcome).toBe("queued");
		expect(prompts(server)).toEqual([]);
		await r.settled();
		const before = prompts(server).length;
		server.setStatus("w2:p1", "working");
		await r.settled();
		await waitUntil(() => prompts(server).length > before);
		expect(prompts(server).at(-1)).toEqual({ target: "beta", text: "[Mensaje de alpha w1:p1] cuando puedas", wait: undefined });
		expect(r.notices).toContain("herdr-tools: [beta] mensaje en cola entregado (esperaba: blocked)");
	});

	it("receptor que aún arranca (launch_pending) → `queued`; un receptor sin vigía: la respuesta avisa de que no llegará evento y que la cola se vacía en la próxima llamada que lo encuentre libre", async () => {
		const server = await startFakeHerdr({ snapshot: launching("w2:p1") });
		fake = server;
		const r = rig(server);
		const out = await send(r.client, { to: "beta", text: "hola" }, { env: r.env, lifecycle: r.lifecycle });
		expect(out.outcome).toBe("queued");
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, idle): en cola — está arrancando (aún no acepta prompts); se entrega en cuanto pase a idle|working. ⚠ beta no está vigilado por esta sesión: no recibirás evento; la cola se entrega en la próxima llamada a herdr_send/herdr_ask que lo encuentre libre (herdr_watch para que se entregue en el acto)",
		);
	});

	it("un pane con mensajes en cola que desaparece → se descartan y se notifica", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		await send(r.client, { to: "beta", text: "uno" }, { env: r.env, lifecycle: r.lifecycle });
		await send(r.client, { to: "beta", text: "dos" }, { env: r.env, lifecycle: r.lifecycle });
		await r.settled();
		server.removePane("w2:p1");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["dropped"]);
		expect(r.notes[0]?.content).toBe("[beta] gone — 2 mensajes en cola sin entregar: descartados (pane cerrado).");
	});
});

/** An agent whose launch is still pending (verified live, #34): `interactive_ready` false, not promptable yet. */
function launching(paneId: string): SessionSnapshot {
	const patch = <T extends { pane_id: string; launch_pending?: boolean; interactive_ready?: boolean }>(a: T): T => (a.pane_id === paneId ? { ...a, launch_pending: true, interactive_ready: false } : a);
	const snapshot = sampleSnapshot();
	return { ...snapshot, agents: snapshot.agents.map(patch) };
}

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
async function waitUntil(check: () => boolean, what = "condition"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("herdr_ask", () => {
	it("constantes con nombre: timeout y líneas por defecto", () => {
		expect(ASK_TIMEOUT_MS).toBe(120_000);
		expect(ASK_LINES).toBe(40);
	});
});

describe("errores de mensajería", () => {
	it("un receptor que no existe → error que lista los agentes disponibles", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const err = await send(r.client, { to: "nadie", text: "hola" }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "nadie" — no existe; agentes: alpha \(w1:p1, pi, working\), beta \(w2:p1, pi, idle\), w2:p2 \(claude, done, sin nombre\)/);
		const err2 = await ask(r.client, { to: "nadie", text: "¿?" }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
		expect((err2 as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask to "nadie" — no existe; agentes: /);
	});
	void HerdrMethodError;
});
