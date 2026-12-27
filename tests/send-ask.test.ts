/**
 * #40 — messaging between two pi through the extension with herdr as the bus (spec §7), identity and
 * the task's trailer (§5.5). Against the fake herdr, by intent (`send`, `ask`); the queue and the
 * interrupt are pi-monitor jobs since #63 (their shells, in tests/mailbox-job.test.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, ASK_WIRE_TIMEOUT_MS, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError, HerdrToolsError } from "../src/errors.ts";
import { ask, ASK_LINES, ASK_TIMEOUT_MAX_MS, ASK_TIMEOUT_MS } from "../src/intents/ask.ts";
import { dispatch } from "../src/intents/dispatch.ts";
import { identityAddress, identityLabel, messageFrame, orchestratorIdentity, questionFrame, taskTrailer } from "../src/intents/identity.ts";
import { send, type SendEnv } from "../src/intents/send.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { gitRunner } from "../src/lifecycle/git.ts";
import { createSetupRunner } from "../src/lifecycle/setup.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import type { AgentInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { trackFeed, waitUntil } from "./feed-harness.ts";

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

/** A receiver still launching (`launch_pending`, not `interactive_ready`): `agent.prompt` would answer `agent_not_ready`, typing nothing. */
function launching(snapshot: SessionSnapshot, paneId: string): SessionSnapshot {
	const patch = <T extends { pane_id: string; launch_pending?: boolean; interactive_ready?: boolean }>(a: T): T => (a.pane_id === paneId ? { ...a, launch_pending: true, interactive_ready: false } : a);
	return { ...snapshot, agents: snapshot.agents.map(patch) };
}

/** A pi without pi-monitor: the immediate forms work, the job forms answer with the recipe. */
const NO_MONITOR: SendEnv["seam"] = { hasMonitor: false, startJob: async () => ({ isError: true, text: "" }) };

/** A pi with pi-monitor: every job starts (`mon-7`), and what it was asked to run is kept. */
function monitorRig(): { seam: SendEnv["seam"]; jobs: { description: string; command: string }[] } {
	const jobs: { description: string; command: string }[] = [];
	return {
		jobs,
		seam: {
			hasMonitor: true,
			async startJob(args) {
				jobs.push(args);
				return { isError: false, taskId: "mon-7", text: "" };
			},
		},
	};
}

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
	const tracked = trackFeed(server);
	const client = createClient({ env, events: tracked.events });
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const notices: string[] = [];
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), onNotice: (c) => notices.push(c), settleLines: 20, onWatchedChanged: () => feed.refresh(), ownPaneId: env.HERDR_PANE_ID, ...(opts.now ? { now: opts.now } : {}) });
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		onInvalidate: tracked.onInvalidate(() => lifecycle.invalidate()),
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
			await tracked.settled();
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
		const out = await send(r.client, { to: "beta", text: "para cuando" }, { env: r.env, seam: NO_MONITOR });
		expect(prompts(server)).toEqual([{ target: "beta", text: "[Mensaje de alpha w1:p1] para cuando", wait: undefined }]);
		expect(out.text).toBe("Enviado a beta (w2:p1, idle): entregado — lo procesa como turno nuevo.");
		expect(out).toMatchObject({ outcome: "delivered", target: "beta", paneId: "w2:p1" });
	});
});

describe("herdr_send: mailbox as jobs (#63)", () => {
	it("blocked → nothing typed, `queued` with the job id; the job is the queued send shell for that pane with the framed text", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		const m = monitorRig();
		const out = await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, seam: m.seam });
		expect(prompts(server)).toEqual([]);
		expect(out).toMatchObject({ outcome: "queued", taskId: "mon-7", target: "beta", paneId: "w2:p1" });
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, blocked): en cola — está blocked (espera aprobación o input de un humano); el job mon-7 lo entrega en cuanto pase a working (steering) o idle|done (turno nuevo); su aviso dirá DELIVERED, REJECTED agent_blocked (se puso blocked antes: nada tecleado, no se reencola) o GONE.",
		);
		expect(m.jobs).toHaveLength(1);
		expect(m.jobs[0].description).toBe("herdr_send → beta (w2:p1)");
		expect(m.jobs[0].command).toContain('agent wait "$pane" --until working --until idle --until done');
		expect(m.jobs[0].command).toContain("text='[Mensaje de alpha w1:p1] cuando puedas'");
		expect(m.jobs[0].command).toContain('agent prompt "$pane" "$text"');
	});

	it("blocked without pi-monitor → `not-queued`: nothing typed, the install line and the recipe", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		const out = await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, seam: NO_MONITOR });
		expect(prompts(server)).toEqual([]);
		expect(out).toMatchObject({ outcome: "not-queued" });
		expect(out).not.toHaveProperty("taskId");
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, blocked): NO en cola — está blocked (espera aprobación o input de un humano). pi-monitor no está cargado en este pi (no hay tool `monitor`). Instálalo con `pi install git:github.com/kcurtet/pi-monitor` y reinicia pi (o /reload), y vuelve a llamar a herdr_send. Receta sin pi-monitor (README, herdr_send): herdr agent wait w2:p1 --until working --until idle --until done && herdr agent prompt w2:p1 <texto>.",
		);
	});

	it("still launching (launch_pending) → as blocked: nothing typed, `queued` with the job id and the queued send shell", async () => {
		const server = await startFakeHerdr({ snapshot: launching(sampleSnapshot(), "w2:p1") });
		fake = server;
		const r = rig(server);
		const m = monitorRig();
		const out = await send(r.client, { to: "beta", text: "ahora no" }, { env: r.env, seam: m.seam });
		expect(prompts(server)).toEqual([]);
		expect(out).toMatchObject({ outcome: "queued", taskId: "mon-7", target: "beta", paneId: "w2:p1" });
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, idle): en cola — está arrancando (aún no acepta prompts); el job mon-7 lo entrega en cuanto pase a working (steering) o idle|done (turno nuevo); su aviso dirá DELIVERED, REJECTED agent_blocked (se puso blocked antes: nada tecleado, no se reencola) o GONE.",
		);
		expect(m.jobs.map((j) => j.description)).toEqual(["herdr_send → beta (w2:p1)"]);
	});

	it.each([
		["with its text", { isError: true, text: "monitor: command too long" }, "monitor: command too long"],
		["isError without text", { isError: true, text: "  " }, "pi-monitor devolvió isError sin texto"],
		["no taskId", { isError: false, text: "started" }, "pi-monitor no devolvió taskId"],
	])("a job that does not start (%s) → the call fails saying why, and nothing is typed", async (_case, started, reason) => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "blocked");
		const seam: SendEnv["seam"] = { hasMonitor: true, startJob: async () => started };
		const err = await send(r.client, { to: "beta", text: "cuando puedas" }, { env: r.env, seam }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe(`herdr-tools: herdr_send to "beta" — el job de herdr_send no arrancó: ${reason}`);
		expect(prompts(server)).toEqual([]);
	});

	it("interrupt on a verified working receiver → `interrupting`: the job types it (no prompt by the tool), the interrupt shell for that pane", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const m = monitorRig();
		const out = await send(r.client, { to: "beta", text: "para ya", interrupt: true }, { env: r.env, seam: m.seam });
		expect(prompts(server)).toEqual([]);
		expect(out).toMatchObject({ outcome: "interrupting", taskId: "mon-7" });
		expect(out.text).toMatch(/^Enviado a beta \(w2:p1, working\): interrupt en curso \(job mon-7\) — /);
		expect(m.jobs[0].description).toBe("herdr_send interrupt → beta (w2:p1)");
		expect(m.jobs[0].command).toContain('pane send-text "$pane" "$text"');
	});

	it("interrupt on working without pi-monitor → the prompt goes as steering, nothing is aborted, and the ⚠ line gives only the continuation (never send-text: the text is already in)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const out = await send(r.client, { to: "beta", text: "para ya", interrupt: true }, { env: r.env, seam: NO_MONITOR });
		expect(prompts(server)).toHaveLength(1);
		expect(out).toMatchObject({ outcome: "delivered" });
		expect(out.text).toBe(
			"Enviado a beta (w2:p1, working): entregado — entra como steering: lo procesa cuando termine la tool call en curso, dentro de ese mismo turno (ojo, verificado en vivo: sustituye la consigna que ese turno aún tenía pendiente). ⚠ interrupt sin job: el mensaje entró como steering y no se aborta nada — sin pi-monitor nadie envía el esc, así que nada queda en su editor; para interrumpir a mano el texto ya está en su turno, va solo el resto. pi-monitor no está cargado en este pi (no hay tool `monitor`). Instálalo con `pi install git:github.com/kcurtet/pi-monitor` y reinicia pi (o /reload), y vuelve a llamar a herdr_send. Receta sin pi-monitor (README, herdr_send): herdr pane send-keys w2:p1 esc && sleep 5 && herdr agent wait w2:p1 --until idle --until done && herdr pane send-keys w2:p1 enter.",
		);
		expect(out.text).not.toContain("send-text");
	});

	it("interrupt on an idle receiver → delivered as a new turn, no esc, no job (an esc would only clear its editor)", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		const m = monitorRig();
		const out = await send(r.client, { to: "beta", text: "para ya", interrupt: true }, { env: r.env, seam: m.seam });
		expect(prompts(server)).toHaveLength(1);
		expect(m.jobs).toEqual([]);
		expect(out).toMatchObject({ outcome: "delivered" });
		expect(out.text).toMatch(/interrupt ignorado: beta está idle, no working/);
	});
});

/** What the receiver's pane shows once it answered: an earlier turn, the echo of the question (wrapped or not), its answer, TUI chrome. */
function paneAfterQuestion(echo: string, answer: string): string {
	return [" turno anterior", ` ${echo}`, ...answer.split("\n").map((l) => ` ${l}`), ` ${"─".repeat(80)}`, " ~/dev/nyx (main)", " ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •", " high"].join("\n");
}

const QUESTION = "[Pregunta de alpha w1:p1 — responde brevemente ahora; tu respuesta se entrega a alpha] ¿Capital de Portugal?";

/** Waits until the fake received `count` requests of that method (an ask is in flight). */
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
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Cuál es la capital de Portugal? Responde solo con la palabra." }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Cómo se escribe un bucle en Go?" }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?" }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "¿Capital de Portugal?", timeoutMs: 5_000 }, { env: r.env });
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
		const err = await ask(r.client, { to: "beta", text: "¿?" }, { env: r.env }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toBe("herdr-tools: herdr_ask to \"beta\" — está blocked (espera aprobación o input de un humano): no se pregunta ni se encola. Sus últimas líneas:\nlisto\nsin warnings");
		expect(prompts(server)).toEqual([]);
	});

	it("se bloquea mientras espera → resultado `blocked` con las últimas líneas", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const pending = ask(r.client, { to: "beta", text: "¿?" }, { env: r.env });
		await requested(server, "agent.wait");
		server.setStatus("w2:p1", "blocked");
		const out = await pending;
		expect(out).toMatchObject({ outcome: "blocked", state: "blocked" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, blocked) está blocked — no respondió: espera aprobación o input de un humano en su pane. Sus últimas líneas:\n\nlisto\nsin warnings");
	});

	it("timeout: a `timeout` result with the current state and the last lines; another question to the same receiver is accepted", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const out = await ask(r.client, { to: "beta", text: "tarda", timeoutMs: 60 }, { env: r.env });
		expect(out).toMatchObject({ outcome: "timeout", state: "working" });
		expect(out).not.toHaveProperty("echoFound"); // no echo was looked for: only `answered` carries it
		expect(out.text).toBe("beta (w2:p1, working) no asentó en 60 ms (estado actual: working). Sus últimas líneas:\n\nlisto\nsin warnings\n\nLa pregunta sigue en su turno.");
		const again = ask(r.client, { to: "beta", text: "otra", timeoutMs: 60 }, { env: r.env });
		await expect(again).resolves.toMatchObject({ outcome: "timeout" });
	});

	it("two questions to the same receiver (by name and by pane_id) are both accepted: the one-in-flight guard was dropped in #63", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server);
		server.setStatus("w2:p1", "working");
		const first = ask(r.client, { to: "beta", text: "uno", timeoutMs: 5_000 }, { env: r.env });
		await requested(server, "agent.wait");
		const second = ask(r.client, { to: "w2:p1", text: "dos", timeoutMs: 5_000 }, { env: r.env });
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
		const pending = ask(r.client, { to: "beta", text: "al límite", timeoutMs: ASK_TIMEOUT_MAX_MS }, { env: r.env });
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
		const err = await ask(r.client, { to: "beta", text: "x", timeoutMs: 300_001 }, { env: r.env }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask timeoutMs — debe ser un entero entre 1 y 300000/);
		for (const lines of [-1, 0, 1.5]) {
			const bad = await ask(r.client, { to: "beta", text: "x", lines }, { env: r.env }).catch((e: unknown) => e);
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
		const err = await send(r.client, { to: "nadie", text: "hola" }, { env: r.env, seam: NO_MONITOR }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		expect((err as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_send to "nadie" — no existe; agentes: alpha \(w1:p1, pi, working\), beta \(w2:p1, pi, idle\), w2:p2 \(claude, done, sin nombre\)/);
		const err2 = await ask(r.client, { to: "nadie", text: "¿?" }, { env: r.env }).catch((e: unknown) => e);
		expect(err2).toBeInstanceOf(HerdrToolsError);
		expect((err2 as HerdrToolsError).message).toMatch(/^herdr-tools: herdr_ask to "nadie" — no existe; agentes: /);
	});
});
