/**
 * #40 — mensajería entre dos pi con la extensión usando herdr como bus (spec §7), identidad y
 * trailer del encargo (§5.5). Contra el fake herdr, por intención (`send`, `ask`) y por ciclo de
 * vida (la cola por receptor y la gracia del interrupt viven en el lifecycle).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, ASK_WIRE_TIMEOUT_MS, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import { ask, ASK_LINES, ASK_TIMEOUT_MAX_MS, ASK_TIMEOUT_MS } from "../src/intents/ask.ts";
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
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), onNotice: (c) => notices.push(c), settleLines: 20, onWatchedChanged: () => feed.refresh(), ownPaneId: env.HERDR_PANE_ID, ...(opts.now ? { now: opts.now } : {}) });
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
		expect(out.text).toBe("Enviado a beta (w2:p1, blocked): en cola — está blocked (espera aprobación o input de un humano); se entrega en cuanto pase a idle|working|done.");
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
			"Enviado a beta (w2:p1, idle): en cola — está arrancando (aún no acepta prompts); se entrega en cuanto pase a idle|working|done. ⚠ beta no está vigilado por esta sesión: no recibirás evento; la cola se entrega en la próxima llamada a herdr_send/herdr_ask que lo encuentre libre (herdr_watch para que se entregue en el acto)",
		);
	});

	it("un pane con mensajes en cola que desaparece → se descartan y se notifica", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		await send(r.client, { to: "beta", text: "uno" }, { env: r.env, lifecycle: r.lifecycle });
		await send(r.client, { to: "beta", text: "dos" }, { env: r.env, lifecycle: r.lifecycle });
		// Still blocked: not one refused prompt (each one is an error line in herdr's server log).
		expect(prompts(server)).toEqual([]);
		await r.settled();
		server.removePane("w2:p1");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["dropped"]);
		expect(r.notes[0]?.content).toBe("[beta] gone — 2 mensajes en cola sin entregar: descartados (pane cerrado).");
	});

	it("cola huérfana (B): un despacho con cola al que se hace herdr_close → el pane sigue seguido por su cola hasta que desaparece: `dropped`, sale de la suscripción y el feed sigue vivo", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([{ watch: { paneId: "w2:p1", agent: "beta", label: "beta", keep: true }, initial: "idle" }]);
		const d = await dispatched(r, "t-q");
		await r.settled();
		server.setStatus(d.paneId, "blocked");
		await r.settled();
		await send(r.client, { to: "t-q", text: "uno" }, { env: r.env, lifecycle: r.lifecycle });
		expect(r.notes.map((n) => n.kind)).toEqual(["blocked"]);
		// The tab is closed with the queue still waiting: the pane is gone from herdr, but its queue keeps it followed.
		expect(await r.lifecycle.close("t-q")).toMatchObject({ outcome: "closed" });
		expect(r.lifecycle.watchedPaneIds()).toEqual(["w2:p1", d.paneId]);
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["blocked", "dropped"]);
		expect(r.notes[1]?.content).toBe("[t-q] gone — 1 mensaje en cola sin entregar: descartados (pane cerrado).");
		expect(r.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		// The subscription was rebuilt WITHOUT the vanished pane and the fake accepted it (a stale pane gets the WHOLE request rejected: that killed the feed).
		await r.settled();
		expect(server.subscriptions.length).toBeGreaterThan(0);
		expect(server.subscriptions.flat().map((s) => s.pane_id)).not.toContain(d.paneId);
		// The feed is ALIVE: a status change of another watched pane still reaches the lifecycle after the resubscription.
		server.setStatus("w2:p1", "working");
		await r.settled();
		server.setStatus("w2:p1", "done");
		await r.settled();
		expect(r.notes.slice(-1)).toMatchObject([{ kind: "settled", state: "done", watch: { paneId: "w2:p1" } }]);
	});

	it("cola huérfana (C): un vigía con cola al que se hace herdr_unwatch → la cola sigue seguida; el pane cerrado a mano → `dropped` y la suscripción se rehace sin él", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([
			{ watch: { paneId: "w2:p1", agent: "beta", label: "beta", keep: true }, initial: "idle" },
			{ watch: { paneId: "w2:p2", agent: null, label: "w2:p2", keep: true }, initial: "done" },
		]);
		await r.settled();
		server.setStatus("w2:p1", "blocked");
		await r.settled();
		await send(r.client, { to: "beta", text: "uno" }, { env: r.env, lifecycle: r.lifecycle });
		expect(r.lifecycle.unwatch("beta")).toMatchObject({ paneId: "w2:p1" });
		expect([...new Set(r.lifecycle.watchedPaneIds())]).toEqual(["w2:p2", "w2:p1"]);
		server.removePane("w2:p1");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["blocked", "dropped"]);
		expect(r.lifecycle.watchedPaneIds()).toEqual(["w2:p2"]);
		await r.settled();
		expect(server.subscriptions.length).toBeGreaterThan(0);
		expect(server.subscriptions.flat().map((s) => s.pane_id)).not.toContain("w2:p1");
		// The feed is ALIVE: a status change of the other watched pane still reaches the lifecycle after the resubscription.
		server.setStatus("w2:p2", "working");
		await r.settled();
		server.setStatus("w2:p2", "done");
		await r.settled();
		expect(r.notes.slice(-1)).toMatchObject([{ kind: "settled", state: "done", watch: { paneId: "w2:p2" } }]);
	});

	it("un receptor blocked con cola que pasa directamente a done (el humano rechazó su tool y el working fue demasiado breve para verlo) → la cola se entrega igual: done acepta prompts (ruling: antes quedaba para siempre, sin evento ni aviso)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([{ watch: { paneId: "w2:p1", agent: "beta", label: "beta", keep: true }, initial: "idle" }]);
		await r.settled();
		server.setStatus("w2:p1", "blocked");
		await r.settled();
		const out = await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, lifecycle: r.lifecycle });
		expect(out.outcome).toBe("queued");
		expect(prompts(server)).toEqual([]);
		server.setStatus("w2:p1", "done");
		await r.settled();
		expect(prompts(server)).toEqual([{ target: "beta", text: "[Mensaje de alpha w1:p1] cuando puedas", wait: undefined }]);
		expect(r.notices).toContain("herdr-tools: [beta] mensaje en cola entregado (esperaba: blocked)");
	});

	it("un receptor working con cola que asienta (working → done): primero el settle, y luego la cola se entrega en ese done", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([{ watch: { paneId: "w2:p1", agent: "beta", label: "beta", keep: true }, initial: "idle" }]);
		await r.settled();
		server.setStatus("w2:p1", "blocked");
		await r.settled();
		await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, lifecycle: r.lifecycle });
		// It works again, but the prompt that delivers the queue is refused once: the message stays queued.
		server.failOnce("agent.prompt", { code: "agent_blocked", message: "agent beta is blocked; prompt not sent" });
		server.setStatus("w2:p1", "working");
		await r.settled();
		await waitUntil(() => server.requests.filter((q) => q.method === "agent.prompt").length === 1);
		await r.settled();
		expect([...new Set(r.lifecycle.watchedPaneIds())]).toEqual(["w2:p1"]);
		server.setStatus("w2:p1", "done");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["blocked", "settled"]);
		expect(prompts(server).at(-1)).toEqual({ target: "beta", text: "[Mensaje de alpha w1:p1] cuando puedas", wait: undefined });
		expect(r.notices).toContain("herdr-tools: [beta] mensaje en cola entregado (esperaba: blocked)");
		expect(r.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
	});
});

describe("herdr_send: interrupt", () => {
	it("receptor working (despacho propio SIN keepOpen): prompt y luego esc; el abort asenta sin retomar → el lifecycle envía un `enter` (ruling D-a: el mensaje pasa a ser un turno nuevo), el aviso lo dice, el tab NO se cierra y el despacho sigue vivo hasta su siguiente settle", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const d = await dispatched(r, "t-int");
		await working(r, d.paneId);
		const out = await send(r.client, { to: "t-int", text: "cambio de plan", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		expect(out.outcome).toBe("delivered");
		expect(out.text).toMatch(/^Enviado a t-int \([^)]+, working\): entregado — entra como steering: .*\(ojo, verificado en vivo: sustituye la consigna que ese turno aún tenía pendiente\)\. esc enviado: aborta la tool call en curso; si en 5 s no retoma la ronda encolada, el mensaje queda en su editor y se le envía un enter para que lo procese como turno nuevo \(recibirás su settled\); si está blocked, recibirás `interrupted`\.$/);
		expect(server.requests.filter((r) => r.method === "agent.prompt").at(-1)?.params.text).toBe("[Mensaje de alpha w1:p1] cambio de plan");
		expect(server.editorText(d.paneId)).toBe("[Mensaje de alpha w1:p1] cambio de plan"); // the esc left the steering text in the editor, unsent
		// The abort settles the turn (verified live: ~700 ms) and leaves the message in the receiver's editor.
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(keys(server)).toEqual([{ target: "t-int", keys: ["esc"] }, { target: "t-int", keys: ["enter"] }]);
		expect(server.turnsOf(d.paneId)).toEqual(["[Mensaje de alpha w1:p1] cambio de plan"]);
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted"]);
		expect(r.notes[0]?.content).toBe("[t-int] interrupt: el abort asentó el turno y el mensaje encolado se envió como turno nuevo — recibirás su settled.");
		expect(server.requests.some((r) => r.method === "tab.close")).toBe(false);
		expect(r.registry.get("t-int")?.status).toBe("live");
		// The turn the `enter` started settles like any other.
		await working(r, d.paneId);
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted", "settled"]);
		expect(server.requests.filter((r) => r.method === "tab.close").map((r) => r.params.tab_id)).toEqual([d.tabId]);
	});

	it("si tras el abort herdr verifica al receptor blocked → jamás se envía el enter: `interrupted` honesto (el mensaje sigue en su editor) y lo dice", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const d = await dispatched(r, "t-blq");
		await working(r, d.paneId);
		await send(r.client, { to: "t-blq", text: "cambio", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		const agent = await r.client.getAgent("t-blq");
		server.answerOnce("agent.get", { result: { type: "agent_info", agent: { ...agent, agent_status: "blocked" } } });
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(keys(server)).toEqual([{ target: "t-blq", keys: ["esc"] }]);
		expect(server.editorText(d.paneId)).toBe("[Mensaje de alpha w1:p1] cambio");
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted"]);
		expect(r.notes[0]?.content).toBe(
			"[t-blq] interrupted — el abort asentó el turno sin retomar; el despacho sigue vivo. El enter automático no se envió: el receptor está blocked (espera aprobación o input de un humano). Verificado en vivo: el mensaje encolado queda en el editor del receptor, sin enviar — un enter (herdr_keys) lo envía como turno nuevo, o edítalo en su pane.",
		);
		expect(r.registry.get("t-blq")?.status).toBe("live");
		// The grace is spent with its notice: a change of that pane still inside the window is just a change (no second `interrupted`).
		server.setStatus(d.paneId, "blocked");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted", "blocked"]);
	});

	it("si el enter automático falla (herdr lo rechaza) → `interrupted` honesto con el error: nada se pierde, el mensaje sigue en el editor", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const d = await dispatched(r, "t-ent");
		await working(r, d.paneId);
		await send(r.client, { to: "t-ent", text: "cambio", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		server.failOnce("agent.send_keys", { code: "invalid_key", message: "unsupported key enter" });
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(keys(server)).toEqual([{ target: "t-ent", keys: ["esc"] }, { target: "t-ent", keys: ["enter"] }]);
		expect(server.editorText(d.paneId)).toBe("[Mensaje de alpha w1:p1] cambio");
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted"]);
		expect(r.notes[0]?.content).toMatch(/^\[t-ent\] interrupted — el abort asentó el turno sin retomar; el despacho sigue vivo\. El enter automático no se envió \(herdr agent\.send_keys: invalid_key — unsupported key enter\)\. Verificado en vivo: /);
	});

	it("nunca al panel propio: una gracia armada sobre el pane de esta sesión no envía el enter", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		await r.lifecycle.watchAll([{ watch: { paneId: "w1:p1", agent: "alpha", label: "alpha", keep: true }, initial: "working" }]);
		await r.settled();
		expect(r.lifecycle.armInterrupt("w1:p1")).toBe(true);
		server.setStatus("w1:p1", "done");
		await r.settled();
		expect(keys(server)).toEqual([]);
		expect(r.notes.map((n) => n.kind)).toEqual(["interrupted"]);
		expect(r.notes[0]?.content).toMatch(/^\[alpha\] interrupted — .*El enter automático no se envió: es el panel propio de esta sesión\. Verificado en vivo: /);
	});

	it("si tras el esc el receptor vuelve a working dentro de la gracia (el settle del abort se verifica como working), la gracia se anula: el settle posterior es un settle normal", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const d = await dispatched(r, "t-resume");
		await working(r, d.paneId);
		await send(r.client, { to: "t-resume", text: "¿sigues?", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		// The abort's `done` arrives, but by then herdr sees the receiver working again (the queued round started).
		const agent = await r.client.getAgent("t-resume");
		server.answerOnce("agent.get", { result: { type: "agent_info", agent: { ...agent, agent_status: "working" } } });
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(r.notes).toEqual([]);
		server.setStatus(d.paneId, "idle");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["settled"]);
		expect(server.requests.filter((r) => r.method === "tab.close")).toHaveLength(1);
	});

	it("con la gracia vencida (reloj inyectado) el settle ya no es `interrupted`: se cierra normalmente", async () => {
		const server = await startFakeHerdr();
		fake = server;
		let now = 1_000_000;
		const r = rig(server, { now: () => now });
		const d = await dispatched(r, "t-late");
		await working(r, d.paneId);
		await send(r.client, { to: "t-late", text: "otro", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		now += 6_000;
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["settled"]);
	});

	it("receptor idle o blocked: jamás se envía esc y la respuesta lo dice (idle: entregado; blocked: en cola)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const idle = await send(r.client, { to: "beta", text: "a", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		expect(idle.outcome).toBe("delivered");
		expect(idle.text).toMatch(
			/ entregado — lo procesa como turno nuevo\. ⚠ beta no está vigilado por esta sesión: no recibirás eventos de él \(herdr_watch para recibir su settled\/blocked\)\. interrupt ignorado: beta está idle, no working — a un receptor idle\/done\/blocked nunca se le envía esc /,
		);
		server.setStatus("w2:p1", "blocked");
		const blocked = await send(r.client, { to: "beta", text: "b", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		expect(blocked.outcome).toBe("queued");
		expect(blocked.text).toMatch(/^Enviado a beta \(w2:p1, blocked\): en cola — .*se entrega en cuanto pase a idle\|working\|done\. interrupt ignorado: beta está blocked, no working/);
		expect(keys(server)).toEqual([]);
	});

	it("si el esc falla, el prompt sí quedó dentro: la respuesta lo dice y no se arma gracia", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.failOnce("agent.send_keys", { code: "invalid_key", message: "unsupported key esc" });
		const r = rig(server);
		const d = await dispatched(r, "t-esc");
		await working(r, d.paneId);
		const out = await send(r.client, { to: "t-esc", text: "x", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		expect(out.text).toMatch(/entregado — entra como steering: .*\. ⚠ el esc NO se envió \(herdr agent\.send_keys: invalid_key — unsupported key esc\): el mensaje sí quedó dentro, como steering — no hay gracia armada\.$/);
		server.setStatus(d.paneId, "done");
		await r.settled();
		expect(r.notes.map((n) => n.kind)).toEqual(["settled"]);
	});

	it("a un receptor working sin vigía el esc se envía igual, pero la respuesta avisa de que no llegará `interrupted`", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const out = await send(r.client, { to: "beta", text: "x", interrupt: true }, { env: r.env, lifecycle: r.lifecycle });
		expect(keys(server)).toEqual([{ target: "beta", keys: ["esc"] }]);
		expect(out.text).toMatch(
			/\. ⚠ esc enviado: aborta la tool call en curso, pero beta no está vigilado por esta sesión: no recibirás `interrupted` — compruébalo con herdr_read\.$/,
		);
	});
});

/** A dispatched agent, registered with the lifecycle like `herdr_dispatch` does: its tab in the fake's workspace w1. */
async function dispatched(r: Rig, name: string): Promise<{ paneId: string; tabId: string }> {
	const created = await r.client.createTab({ cwd: "/tmp", label: name, workspaceId: "w1" });
	const initial = await r.client.startAgent({ name, kind: "pi", paneId: created.paneId, args: [], timeoutMs: 60_000 });
	r.lifecycle.register({
		record: { agent: name, taskId: `hd-${name}`, topology: "tab", targetId: created.tabId, paneId: created.paneId, tabId: created.tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: false, createdAt: 0, kind: "pi", title: "x" },
		initial,
	});
	await r.settled();
	return { paneId: created.paneId, tabId: created.tabId };
}

/** The pane starts a turn and the lifecycle has seen it working. */
async function working(r: Rig, paneId: string): Promise<void> {
	if (!fake) throw new Error("fake not started");
	fake.setStatus(paneId, "working");
	await r.settled();
}

/** The `agent.send_keys` / `pane.send_keys` the fake received. */
function keys(server: FakeHerdr): { target?: string; keys: string[] }[] {
	return server.requests.filter((r) => r.method === "agent.send_keys" || r.method === "pane.send_keys").map((r) => ({ target: r.params.target === undefined ? undefined : String(r.params.target), keys: Array.isArray(r.params.keys) ? r.params.keys.map(String) : [] }));
}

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

/** What the receiver's pane shows once it answered: an earlier turn, the echo of the question (wrapped or not), its answer, TUI chrome. */
function paneAfterQuestion(echo: string, answer: string): string {
	return [" turno anterior", ` ${echo}`, ...answer.split("\n").map((l) => ` ${l}`), ` ${"─".repeat(80)}`, " ~/dev/nyx (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n");
}

const QUESTION = "[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿Capital de Portugal?";

/** Waits until the fake received a request of that method (the ask is in flight). */
async function requested(server: FakeHerdr, method: string, count = 1): Promise<void> {
	await waitUntil(() => server.requests.filter((r) => r.method === method).length >= count, method);
}

describe("herdr_ask", () => {
	it("constantes con nombre: timeout y líneas por defecto", () => {
		expect(ASK_TIMEOUT_MS).toBe(120_000);
		expect(ASK_LINES).toBe(40);
	});

	it("receptor idle: agent.prompt CON wait (server-side) hasta idle|done|blocked; la respuesta es su turno limpio tras el eco de la pregunta", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "Lisboa") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "working");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(prompts(server)).toEqual([{ target: "beta", text: QUESTION, wait: { until: ["idle", "done", "blocked"], timeout_ms: ASK_TIMEOUT_MS } }]);
		expect(out).toMatchObject({ outcome: "answered", target: "beta", paneId: "w2:p1", state: "done" });
		expect(out.text).toBe("Respuesta de beta (w2:p1, done):\n\nLisboa");
	});

	it("el eco plegado por el ancho del pane se reconstruye: la respuesta empieza tras la última línea del eco", async () => {
		const wrapped = "[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿Cuál es la capital de\n Portugal? Responde solo con la palabra.";
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(wrapped, "The user asks…\n Lisboa") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Cuál es la capital de Portugal? Responde solo con la palabra." }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out.text).toBe("Respuesta de beta (w2:p1, done):\n\nThe user asks…\n Lisboa"); // dedent, not trim: the continuation line keeps its extra indent
	});

	it("la respuesta conserva la indentación relativa de sus bloques de código (el mismo dedent que herdr_read): no se recorta línea a línea", async () => {
		const echo = "[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿Cómo se escribe un bucle en Go?";
		const answer = "Así:\n\n    for i := range 10 {\n        fmt.Println(i)\n    }\n\nFin.";
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(echo, answer) });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Cómo se escribe un bucle en Go?" }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: true });
		expect(out.text).toBe(`Respuesta de beta (w2:p1, done):\n\n${answer}`);
	});

	it("sin eco de la pregunta en la lectura (el turno anterior acabó entre agent.get y agent.wait: la pregunta arrancó un turno que nadie esperó) → la salida lo dice con ⚠ y no lo vende como respuesta segura", async () => {
		const server = await startFakeHerdr();
		fake = server;
		// The pane only shows an OLD turn: the question's echo (and its answer) are not there yet.
		server.setReads({ ...server.reads(), "w2:p1": [" turno anterior", " VIEJO", ` ${"─".repeat(80)}`, " ~/dev/nyx (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n") });
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.wait");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: false, answer: "turno anterior\nVIEJO" });
		expect(out.text).toBe(
			"⚠ beta (w2:p1, done): sin eco de la pregunta en su lectura — lo que sigue puede ser el turno ANTERIOR, no la respuesta (el turno que la pregunta arrancó puede no haber asentado antes de esta lectura; compruébalo con herdr_read).\n\nturno anterior\nVIEJO",
		);
	});

	it("un eco de OTRA pregunta anterior tampoco cuenta: mismo ⚠", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion("[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿Otra cosa?", "VIEJO") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: false, answer: "VIEJO" });
		expect(out.text).toMatch(/^⚠ beta \(w2:p1, done\): sin eco de la pregunta en su lectura — /);
	});

	it("el eco está pero no hay NADA tras él (visto en vivo una vez: la lectura a done no traía aún la respuesta) → ⚠ y no un `Respuesta de` vacío", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "") });
		const r = rig(server);
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.prompt");
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", echoFound: true, answer: "" });
		expect(out.text).toBe(
			"⚠ beta (w2:p1, done): la pregunta está en su lectura pero no hay nada tras su eco — su turno puede no haber terminado de pintarse al leerlo: compruébalo con herdr_read o pregunta de nuevo.",
		);
	});

	it("receptor working: la pregunta entra como steering (agent.prompt sin wait) y agent.wait {until, timeout} hasta su asentamiento", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.setReads({ ...server.reads(), "w2:p1": paneAfterQuestion(QUESTION, "4") });
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.wait");
		expect(prompts(server)).toEqual([{ target: "beta", text: QUESTION, wait: undefined }]);
		expect(server.requests.find((q) => q.method === "agent.wait")?.params).toEqual({ target: "beta", until: ["idle", "done", "blocked"], timeout_ms: 5_000 });
		server.setStatus("w2:p1", "done");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "answered", state: "done" });
		expect(out.text).toBe("Respuesta de beta (w2:p1, done):\n\n4");
	});

	it("receptor ya blocked → error inmediato (no se pregunta ni se encola) con sus últimas líneas", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		const err = await ask(r.client, { to: "beta", text: "¿?" }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe("herdr-tools: herdr_ask to \"beta\" — está blocked (espera aprobación o input de un humano): no se pregunta ni se encola. Sus últimas líneas:\nlisto\nsin warnings");
		expect(prompts(server)).toEqual([]);
	});

	it("se bloquea mientras espera → resultado `blocked` con las últimas líneas", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿?" }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.wait");
		server.setStatus("w2:p1", "blocked");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "blocked", state: "blocked" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, blocked) está blocked — no respondió: espera aprobación o input de un humano en su pane. Sus últimas líneas:\n\nlisto\nsin warnings");
	});

	it("timeout: resultado `timeout` con el estado actual y las últimas líneas, sin quedar preguntas en vuelo (otra al mismo receptor entra)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const out = await ask(r.client, { to: "beta", text: "tarda", timeoutMs: 60 }, { env: r.env, lifecycle: r.lifecycle });
		expect(out).toMatchObject({ outcome: "timeout", state: "working" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, working) no asentó en 60 ms (estado actual: working). Sus últimas líneas:\n\nlisto\nsin warnings\n\nLa pregunta sigue en su turno; no queda ninguna pregunta en vuelo.");
		const again = ask(r.client, { to: "beta", text: "otra", timeoutMs: 60 }, { env: r.env, lifecycle: r.lifecycle });
		await expect(again).resolves.toMatchObject({ outcome: "timeout" });
	});

	it("máximo UNA pregunta en vuelo por receptor: otra al mismo (por nombre o por pane_id) mientras → error inmediato", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const first = ask(r.client, { to: "beta", text: "uno", timeoutMs: 5_000 }, { env: r.env, lifecycle: r.lifecycle });
		await requested(server, "agent.wait");
		const second = await ask(r.client, { to: "w2:p1", text: "dos" }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
		expect(second).toBeInstanceOf(HerdrToolsError);
		expect((second as HerdrToolsError).message).toBe('herdr-tools: herdr_ask to "w2:p1" — ya hay una pregunta en vuelo para ese receptor (beta): espera su respuesta');
		expect(prompts(server)).toHaveLength(1);
		server.setStatus("w2:p1", "done");
		await expect(first).resolves.toMatchObject({ outcome: "answered" });
	});

	it("timeoutMs en el límite (ASK_TIMEOUT_MAX_MS) se acepta y viaja tal cual: el hilo de herdr_ask vive más que esa espera, así que a quien corta es el `timeout` del servidor (el resultado `timeout`), nunca el transporte", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "al límite", timeoutMs: ASK_TIMEOUT_MAX_MS }, { env: r.env, lifecycle: r.lifecycle });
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
		const err = await ask(r.client, { to: "beta", text: "x", timeoutMs: 300_001 }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask timeoutMs — debe ser un entero entre 1 y 300000/);
		for (const lines of [-1, 0, 1.5]) {
			const bad = await ask(r.client, { to: "beta", text: "x", lines }, { env: r.env, lifecycle: r.lifecycle }).catch((e: unknown) => e);
			expect(bad).toBeInstanceOf(HerdrToolsError);
			expect((bad as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask lines — debe ser un entero ≥ 1 /);
		}
		expect(prompts(server)).toEqual([]);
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
		expect(err2).toBeInstanceOf(HerdrToolsError);
		expect((err2 as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask to "nadie" — no existe; agentes: /);
	});
});
