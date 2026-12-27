import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { socketEventTransport, type EventTransport } from "../src/transport/events.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { gitRunner } from "../src/lifecycle/git.ts";
import { type DispatchRecord, DispatchRegistry } from "../src/lifecycle/registry.ts";
import { diffSnapshot } from "../src/lifecycle/transitions.ts";
import { cleanupWorktree, type WorktreeCleanup } from "../src/lifecycle/worktree.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import type { SessionSnapshot } from "../src/herdr-types.ts";

let fake: FakeHerdr | undefined;
/** Every feed a harness created: stopped after the test so no socket outlives it. */
const feeds: InvalidationFeed[] = [];
afterEach(async () => {
	for (const feed of feeds.splice(0)) feed.stop();
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

interface Harness {
	client: HerdrClient;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	feed: InvalidationFeed;
	notes: LifecycleNotification[];
	errors: unknown[];
	/** Waits until the notifications reach `count`, or times out. */
	until(count: number, timeoutMs?: number): Promise<LifecycleNotification[]>;
	/** Waits for the debounced refresh and the snapshot read it triggers (not a fixed sleep). */
	settled(): Promise<void>;
}

/** `cleanupWorktree: true` wires the real conservative cleanup (git from this process); `cleanup` replaces it. */
interface HarnessOptions {
	reconnectDelaysMs?: number[];
	cleanupWorktree?: boolean;
	cleanup?: (rec: DispatchRecord) => Promise<WorktreeCleanup>;
}

function harness(server: FakeHerdr, opts: HarnessOptions = {}): Harness {
	/**
	 * Every signal that will reach the feed — a change made to the fake, a handshake of a (re)subscription — is marked
	 * with the invalidation count of that moment. The feed debounces: once the count passes the LAST mark, the timer that
	 * signal started or joined has fired and nothing newer is pending — the feed is quiet. `settled()` waits for exactly
	 * that: no fixed sleep.
	 */
	let invalidations = 0;
	const marks: number[] = [];
	const mark = () => void marks.push(invalidations);
	const quiet = () => invalidations > (marks.at(-1) ?? 0);
	const setStatus = server.setStatus;
	server.setStatus = (paneId, status) => (mark(), setStatus(paneId, status));
	const removePane = server.removePane;
	server.removePane = (paneId) => (mark(), removePane(paneId));
	const removeAgent = server.removeAgent;
	server.removeAgent = (paneId) => (mark(), removeAgent(paneId));
	const emitEvent = server.emitEvent;
	server.emitEvent = (event, data, opts) => (mark(), emitEvent(event, data, opts));
	const dropSubscriptions = server.dropSubscriptions;
	server.dropSubscriptions = () => (mark(), dropSubscriptions());
	const loseEvents = server.loseEvents;
	server.loseEvents = () => (mark(), loseEvents());
	const realEvents = socketEventTransport({ socketPath: server.socketPath });
	const events: EventTransport = {
		open(opts) {
			const conn = realEvents.open(opts);
			// The feed marks the handshake with its own `subscription_started` signal before this runs.
			conn.started.then(mark, () => {});
			return conn;
		},
	};
	const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath }, events });
	const registry = new DispatchRegistry();
	const notes: LifecycleNotification[] = [];
	const errors: unknown[] = [];
	const cleanup = opts.cleanup ?? (opts.cleanupWorktree ? (rec: DispatchRecord) => cleanupWorktree({ client, git: gitRunner }, rec) : undefined);
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), onError: (e) => errors.push(e), settleLines: 20, onWatchedChanged: () => feed.refresh(), ...(cleanup ? { cleanupWorktree: cleanup } : {}) });
	/** The last snapshot re-read the feed asked for (and everything it triggered), awaited by `settled()`. */
	let pending: Promise<void> | undefined;
	const feed = createInvalidationFeed({
		client,
		subscriptions: () => [...GLOBAL_SUBSCRIPTIONS, ...lifecycle.watchedPaneIds().map(statusSubscription)],
		onInvalidate: () => {
			invalidations++;
			pending = lifecycle.invalidate();
			return pending;
		},
		debounceMs: 10,
		reconnectDelaysMs: opts.reconnectDelaysMs ?? [5, 5, 5],
	});
	feeds.push(feed);
	return {
		client,
		registry,
		lifecycle,
		feed,
		notes,
		errors,
		async until(count, timeoutMs = 2000) {
			const deadline = Date.now() + timeoutMs;
			while (notes.length < count) {
				if (Date.now() > deadline) throw new Error(`timeout: ${notes.length}/${count} notifications (${notes.map((n) => n.kind).join(",")})`);
				await new Promise((r) => setTimeout(r, 10));
			}
			return notes.slice(0, count);
		},
		/** Waits for the last signal's debounce to become a snapshot read, then awaits that read (and any it asked for): no fixed sleep. */
		async settled() {
			await waitUntil(quiet, "the debounced signal to become a snapshot read");
			while (pending) {
				const current = pending;
				pending = undefined;
				await current;
			}
		},
	};
}

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
async function waitUntil(check: () => boolean, what = "condition"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Creates a tab in the fake, registers a dispatch on its pane like `herdr_dispatch` does. */
async function dispatchedTab(h: Harness, opts: { name?: string; keepOpen?: boolean } = {}): Promise<{ name: string; paneId: string; tabId: string }> {
	const name = opts.name ?? "t-uno";
	const created = await h.client.createTab({ cwd: "/tmp", label: name, workspaceId: "w1" });
	const initial = await h.client.startAgent({ name, kind: "pi", paneId: created.paneId, args: [], timeoutMs: 60_000 });
	h.lifecycle.register({
		record: { agent: name, taskId: "hd-1", topology: "tab", targetId: created.tabId, paneId: created.paneId, tabId: created.tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: opts.keepOpen ?? false, createdAt: 0, kind: "pi", title: "responde solo OK" },
		initial,
	});
	return { name, paneId: created.paneId, tabId: created.tabId };
}

describe("diffSnapshot (pure)", () => {
	const snapshot = sampleSnapshot();
	it("first sight: every watched pane reports a change from `undefined`", () => {
		const t = diffSnapshot(new Map(), snapshot, ["w1:p1", "w2:p2"]);
		expect(t).toEqual([
			{ kind: "status", paneId: "w1:p1", from: undefined, to: "working" },
			{ kind: "status", paneId: "w2:p2", from: undefined, to: "done" },
		]);
	});
	it("no change → nothing; a change → from/to", () => {
		expect(diffSnapshot(new Map([["w2:p1", "idle"]]), snapshot, ["w2:p1"])).toEqual([]);
		expect(diffSnapshot(new Map([["w2:p1", "working"]]), snapshot, ["w2:p1"])).toEqual([{ kind: "status", paneId: "w2:p1", from: "working", to: "idle" }]);
	});
	it("pane missing → gone (pane cerrado); pane without agent → gone (agente ausente); unknown changes nothing", () => {
		expect(diffSnapshot(new Map([["w9:p9", "working"]]), snapshot, ["w9:p9"])).toEqual([{ kind: "gone", paneId: "w9:p9", reason: "pane cerrado" }]);
		expect(diffSnapshot(new Map([["w1:p2", "working"]]), snapshot, ["w1:p2"])).toEqual([{ kind: "gone", paneId: "w1:p2", reason: "agente ausente" }]);
		const unknown: SessionSnapshot = { ...snapshot, agents: snapshot.agents.map((a) => (a.pane_id === "w2:p1" ? { ...a, agent_status: "unknown" } : a)) };
		expect(diffSnapshot(new Map([["w2:p1", "working"]]), unknown, ["w2:p1"])).toEqual([]);
	});
});

describe("lifecycle: working → settle", () => {
	it("working → done: notification `settled (done)` with the clean output, the tab is closed, the record is closed", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled(); // subscription_started → first refresh (idle → nothing)
		fake.setStatus(d.paneId, "working");
		await h.settled();
		expect(h.notes).toEqual([]);
		fake.setStatus(d.paneId, "done");
		const [n] = await h.until(1);
		await h.settled();
		expect(n).toMatchObject({ kind: "settled", agent: d.name, state: "done", keepOpen: false });
		expect(n?.content).toBe("[t-uno] settled (done)\n\nOK");
		expect(fake.requests.map((r) => r.method)).toContain("agent.get"); // anti-blip verification
		expect(fake.requests.filter((r) => r.method === "tab.close").map((r) => r.params)).toEqual([{ tab_id: d.tabId }]);
		expect(h.registry.get(d.name)?.status).toBe("closed");
		expect(h.notes).toHaveLength(1);
	});

	it("done → idle (viewed later) is NOT a new settle", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h, { keepOpen: true });
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		await h.until(1);
		await h.settled();
		fake.setStatus(d.paneId, "idle");
		await h.settled();
		expect(h.notes).toHaveLength(1);
	});

	it("keepOpen: settle notifies with the keepOpen note, nothing is closed, the record stays live", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h, { keepOpen: true });
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "idle");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] settled (idle)\n\nOK\n\n(keepOpen: el pane queda abierto — para otra ronda usa herdr_send y recibirás otro settled; ciérralo con herdr_close)");
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("live");
		// a second round settles again
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		await h.until(2);
		expect(h.notes[1]).toMatchObject({ kind: "settled", state: "done" });
	});

	it("a settle whose close fails: the record stays LIVE (herdr_close can retry), the notification says so, and a later close works", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		const [n] = await h.until(1);
		expect(n?.kind).toBe("settled");
		expect(n?.content).toMatch(/\n\n⚠ close de tab w1:t2 falló: herdr tab\.close: internal_error — boom — el despacho sigue vivo: ciérralo con herdr_close$/);
		expect(h.registry.get(d.name)?.status).toBe("live");
		expect(await h.lifecycle.close(d.name)).toEqual({ name: d.name, outcome: "closed", topology: "tab", targetId: d.tabId });
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("a settle whose read fails still notifies, saying why there is no output", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.setReadFailure(d.paneId, { code: "agent_read_failed", message: "nope" });
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		const [n] = await h.until(1);
		expect(n?.content).toMatch(/^\[t-uno\] settled \(done\)\n\n\(sin captura de salida — no se pudo leer al agente: herdr agent\.read: agent_read_failed — nope; usa herdr_read si sigue vivo\)$/);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("empty output → the '(sin captura de salida…)' placeholder", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		fake.setReads({ [d.paneId]: "" });
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] settled (done)\n\n(sin captura de salida — léelo con herdr_read si sigue vivo)");
	});
});

describe("lifecycle: blocked / gone / blip / no-working", () => {
	it("working → blocked: notification, NEVER closed, record live; blocked → working → done settles afterwards", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "blocked");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo.");
		await h.settled();
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("live");
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		await h.until(2);
		expect(h.notes[1]?.kind).toBe("settled");
	});

	it("a dispatch that is already blocked when registered gets the blocked notice at registration", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const created = await h.client.createTab({ cwd: "/tmp", label: "t-blocked", workspaceId: "w1" });
		await h.client.startAgent({ name: "t-blocked", kind: "pi", paneId: created.paneId, args: [], timeoutMs: 60_000 });
		fake.setStatus(created.paneId, "blocked");
		h.lifecycle.register({
			record: { agent: "t-blocked", taskId: "hd-1", topology: "tab", targetId: created.tabId, paneId: created.paneId, tabId: created.tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: false, createdAt: 0, kind: "pi", title: "x" },
			initial: await h.client.getAgent("t-blocked"),
		});
		expect(h.notes.map((n) => n.kind)).toEqual(["blocked"]);
	});

	it("pane closed by hand → `gone — pane cerrado`, record closed, no close call", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.removePane(d.paneId);
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] gone — pane cerrado. El despacho queda cerrado.");
		await h.settled();
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("agent exits but the pane stays (shell left) → `gone — agente ausente`", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.removeAgent(d.paneId);
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] gone — agente ausente. El despacho queda cerrado.");
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("blip: the snapshot says done but the verified status is working → settle suppressed with zero effects, the real settle arrives later", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		// herdr answers agent.get with "working" while the snapshot already said done
		fake.on("agent.get", () => ({ result: { type: "agent_info", agent: { pane_id: d.paneId, agent_status: "working", name: "t-uno" } } }));
		fake.setStatus(d.paneId, "done");
		await h.settled();
		expect(h.notes).toEqual([]);
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);
		// herdr tells the truth again: the next settle goes through
		fake.on("agent.get", (req) => ({ result: { type: "agent_info", agent: { pane_id: d.paneId, agent_status: "done", name: "t-uno" } } }));
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		await h.until(1);
		expect(h.notes[0]?.kind).toBe("settled");
	});

	it("settle without a seen working (idle → done at start) → nothing happens, still watched", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.setStatus(d.paneId, "done"); // pi shows "done" right after startup
		await h.settled();
		expect(h.notes).toEqual([]);
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("live");
		expect(fake.subscriptions.flat().some((s) => s.pane_id === d.paneId)).toBe(true);
	});
});

describe("lifecycle: feed", () => {
	it("registering a dispatch subscribes to its pane's status (reconnects with the new set)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		expect(fake.subscriptions).toHaveLength(1);
		expect(fake.subscriptions[0]).toEqual(expect.arrayContaining([{ type: "pane.agent_status_changed", pane_id: d.paneId }, { type: "tab.closed" }]));
		expect(fake.requests.filter((r) => r.method === "events.subscribe")).toHaveLength(2);
	});

	it("the subscription dying → reconnects with backoff, re-reads the snapshot, and transitions keep arriving", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake, { reconnectDelaysMs: [60, 60] });
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		const subscribes = () => fake!.requests.filter((r) => r.method === "events.subscribe").length;
		const before = subscribes();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.dropSubscriptions();
		await waitUntil(() => h.feed.state === "reconnecting", "the backoff after the drop");
		await waitUntil(() => h.feed.state === "subscribed" && subscribes() === before + 1, "the reconnect after the backoff");
		await h.settled();
		expect(fake.requests.filter((r) => r.method === "events.subscribe")).toHaveLength(before + 1);
		// a missed change while disconnected is caught by the re-read on subscription_started
		fake.setStatus(d.paneId, "done");
		await h.until(1);
		expect(h.notes[0]?.kind).toBe("settled");
	});

	it("handshake rejected (a watched pane vanished while disconnected — herdr rejects the WHOLE request) → snapshot re-read, `gone`, resubscribed with the fresh set; the feed never dies", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake, { reconnectDelaysMs: [20, 20] });
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		const subscribes = () => fake!.requests.filter((r) => r.method === "events.subscribe").length;
		const before = subscribes();
		fake.dropSubscriptions();
		fake.removePane(d.paneId); // vanished while disconnected: no event reaches this session
		await waitUntil(() => h.feed.state === "subscribed" && subscribes() >= before + 2, "the fresh subscription");
		expect(h.notes.map((n) => n.kind)).toEqual(["gone"]);
		expect(h.registry.get(d.name)?.status).toBe("closed");
		expect(fake.subscriptions).toHaveLength(1);
		expect(fake.subscriptions[0].some((s) => s.pane_id === d.paneId)).toBe(false);
		expect(fake.requests.some((r) => r.method === "tab.close")).toBe(false); // gone never closes
		// and the feed is alive for the remaining dispatches
		const other = await dispatchedTab(h, { name: "t-dos" });
		fake.setStatus(other.paneId, "working");
		await h.settled();
		fake.setStatus(other.paneId, "done");
		await h.until(2);
		expect(h.notes[1]?.kind).toBe("settled");
	});

	it("`events_lost` (error reply with the subscription id, then the connection closes — socket-api.mdx) → resubscribe + fresh read", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		const reads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
		const subscribes = () => fake!.requests.filter((r) => r.method === "events.subscribe").length;
		const [n, s] = [reads(), subscribes()];
		fake.loseEvents();
		await waitUntil(() => h.feed.state === "subscribed" && subscribes() >= s + 1, "the resubscription after events_lost");
		await h.settled();
		expect(h.feed.state).toBe("subscribed");
		expect(subscribes()).toBe(s + 1);
		expect(reads()).toBe(n + 1);
		// and transitions keep arriving on the new connection
		fake.setStatus(d.paneId, "done");
		await h.until(1);
		expect(h.notes[0]?.kind).toBe("settled");
	});

	it("signals during a read are coalesced into ONE extra read (serialized refresh)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await h.settled();
		const reads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
		const n = reads();
		fake.emitEvent("tab_closed", { type: "tab_closed", tab_id: "wX:t9", workspace_id: "wX" });
		fake.emitEvent("pane_created", { type: "pane_created", pane_id: "wX:p9" });
		await h.settled();
		expect(reads()).toBe(n + 1);
	});

	it("a successful tool call during the backoff retries at once — the delay is not waited (ensureRunning since 615eb89)", async () => {
		const failingTransport = (): { events: EventTransport; opens: () => number } => {
			let opens = 0;
			return {
				opens: () => opens,
				events: {
					open() {
						opens++;
						return { started: Promise.reject(new Error("socket inaccesible — ENOENT")), close: () => {} };
					},
				},
			};
		};
		const pong = { request: async () => ({ type: "pong", version: "0.9.5", protocol: 22 }) };
		// A backoff far longer than the test: only an immediate retry can be observed.
		const slow = failingTransport();
		const feed = createInvalidationFeed({ client: createClient({ env: { ...IN_HERDR }, transport: pong, events: slow.events }), subscriptions: () => GLOBAL_SUBSCRIPTIONS, onInvalidate: () => {}, reconnectDelaysMs: [60_000, 60_000] });
		feeds.push(feed);
		await expect(feed.start()).rejects.toThrow("ENOENT");
		expect(feed.state).toBe("reconnecting");
		expect(slow.opens()).toBe(1);
		const started = Date.now();
		await expect(feed.ensureRunning()).rejects.toThrow("ENOENT"); // herdr just answered a tool call: retry NOW
		expect(slow.opens()).toBe(2);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(feed.state).toBe("reconnecting");
		// Control: without the tool call the same wait leaves the counter untouched.
		const control = failingTransport();
		const quiet = createInvalidationFeed({ client: createClient({ env: { ...IN_HERDR }, transport: pong, events: control.events }), subscriptions: () => GLOBAL_SUBSCRIPTIONS, onInvalidate: () => {}, reconnectDelaysMs: [60_000, 60_000] });
		feeds.push(quiet);
		await expect(quiet.start()).rejects.toThrow("ENOENT");
		await new Promise((r) => setTimeout(r, 100));
		expect(control.opens()).toBe(1);
	});

	it("a herdr that never answers: bounded attempts, then `dead` — no retry loop; ensureRunning() revives it", async () => {
		let opens = 0;
		const events: EventTransport = {
			open() {
				opens++;
				return { started: Promise.reject(new Error("socket inaccesible — ENOENT")), close: () => {} };
			},
		};
		const client = createClient({ env: { ...IN_HERDR }, transport: { request: async () => ({ type: "pong", version: "0.9.5", protocol: 22 }) }, events });
		const feed = createInvalidationFeed({ client, subscriptions: () => GLOBAL_SUBSCRIPTIONS, onInvalidate: () => {}, reconnectDelaysMs: [5, 5] });
		await expect(feed.start()).rejects.toThrow("ENOENT");
		await waitUntil(() => opens === 3, "the two retries"); // 1 + 2 retries
		await waitUntil(() => feed.state === "dead", "dead once the attempts are spent");
		await new Promise((r) => setTimeout(r, 30)); // 6× the backoff: a retry loop would have reopened by now
		expect(opens).toBe(3); // still dead, nothing in a loop
		await expect(feed.ensureRunning()).rejects.toThrow("ENOENT");
		expect(opens).toBe(4);
		feed.stop();
		expect(feed.state).toBe("stopped");
	});

	it("the backoff is earned back by STABILITY, not by a handshake: a herdr that accepts and dies at once spends its attempts; a subscription that lasts stableMs starts them over", async () => {
		const conns: { kill: () => void }[] = [];
		const events: EventTransport = {
			open({ handlers }) {
				conns.push({ kill: () => handlers.onClosed("herdr went away") });
				return { started: Promise.resolve(), close: () => {} };
			},
		};
		const client = createClient({ env: { ...IN_HERDR }, transport: { request: async () => ({ type: "pong", version: "0.9.5", protocol: 22 }) }, events });
		const feed = createInvalidationFeed({ client, subscriptions: () => GLOBAL_SUBSCRIPTIONS, onInvalidate: () => {}, reconnectDelaysMs: [5, 5], stableMs: 30 });
		await feed.start();
		expect(feed.state).toBe("subscribed");
		// Every handshake succeeds but no subscription lasts: the attempts add up.
		for (let i = 0; i < 2; i++) {
			conns.at(-1)!.kill();
			await waitUntil(() => conns.length === i + 2, `reconnect ${i + 1}`);
		}
		expect(feed.state).toBe("subscribed");
		// The only way to get the two attempts back is to stay up for stableMs (30 ms here): a little longer than that.
		await new Promise((r) => setTimeout(r, 50));
		for (let i = 2; i < 4; i++) {
			conns.at(-1)!.kill();
			await waitUntil(() => conns.length === i + 2, `reconnect ${i + 1}`);
		}
		conns.at(-1)!.kill();
		await waitUntil(() => feed.state === "dead", "dead once the earned-back attempts are spent");
		expect(conns).toHaveLength(5); // 1 + 2 + 2: no attempt forgiven without stability, two earned back
		feed.stop();
	});
});

describe("lifecycle: refresh cycle and feed error reporting", () => {
	it("invalidate() during a read returns the promise of the cycle in progress, resolved after the extra read", async () => {
		fake = await startFakeHerdr();
		const slow = (ms: number) => async () => {
			await new Promise((r) => setTimeout(r, ms));
			return { result: { type: "session_snapshot", snapshot: sampleSnapshot() } };
		};
		fake.on("session.snapshot", slow(60));
		const h = harness(fake);
		const reads = () => fake!.requests.filter((r) => r.method === "session.snapshot").length;
		const first = h.lifecycle.invalidate();
		const during = h.lifecycle.invalidate(); // lands mid-read
		const third = h.lifecycle.invalidate();
		let resolved = 0;
		void first.then(() => resolved++);
		await new Promise((r) => setTimeout(r, 20));
		expect(resolved).toBe(0); // the mid-read signal asked for one more read: nothing resolves before it
		await Promise.all([first, during, third]);
		expect(reads()).toBe(2);
		expect(h.lifecycle.watchedPaneIds()).toEqual([]);
	});

	it("an onInvalidate that rejects reaches onError (debounced path and handshake-rejection path), never swallowed", async () => {
		fake = await startFakeHerdr();
		const errors: unknown[] = [];
		const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		let rejectNext = false;
		const feed = createInvalidationFeed({
			client,
			subscriptions: () => GLOBAL_SUBSCRIPTIONS,
			onInvalidate: () => (rejectNext ? Promise.reject(new Error("snapshot boom")) : undefined),
			onError: (e) => errors.push(e),
			debounceMs: 1,
			reconnectDelaysMs: [5, 5],
		});
		feeds.push(feed);
		await feed.start();
		await new Promise((r) => setTimeout(r, 30)); // subscription_started → first (fine) read
		expect(errors).toEqual([]);
		rejectNext = true;
		fake.emitEvent("tab_closed", { type: "tab_closed", tab_id: "wX:t9", workspace_id: "wX" });
		await new Promise((r) => setTimeout(r, 30));
		expect(errors.map((e) => (e as Error).message)).toEqual(["snapshot boom"]);
		// handshake rejected: the re-read rejects too → reported, then the normal backoff applies
		fake.dropSubscriptions();
		await waitUntil(() => errors.length >= 2 && feed.state === "subscribed", "the rejection reported again through the new subscription");
		expect(errors.length).toBeGreaterThanOrEqual(2);
		expect(feed.state).toBe("subscribed");
	});
});

describe("lifecycle: close and shutdown", () => {
	it("close a live keepOpen dispatch: topology closed, record closed, idempotent, unknown target listed", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h, { keepOpen: true });
		await h.settled();
		expect(await h.lifecycle.close(d.name)).toEqual({ name: d.name, outcome: "closed", topology: "tab", targetId: d.tabId });
		expect(await h.lifecycle.close(d.name)).toEqual({ name: d.name, outcome: "already-closed" });
		expect(fake.requests.filter((r) => r.method === "tab.close")).toHaveLength(1);
		expect(h.registry.live()).toEqual([]);
		expect(await h.lifecycle.close("ghost")).toEqual({ name: "ghost", outcome: "unknown", live: [] });
	});

	it("closeAll (session_shutdown): closes everything live, one failed close never stops the rest and never throws", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const a = await dispatchedTab(h, { name: "t-a", keepOpen: true });
		const b = await dispatchedTab(h, { name: "t-b", keepOpen: true });
		await h.settled();
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		const outcomes = await h.lifecycle.closeAll();
		expect(outcomes).toEqual([
			{ name: a.name, outcome: "close-failed", error: "herdr tab.close: internal_error — boom" },
			{ name: b.name, outcome: "closed", topology: "tab", targetId: b.tabId },
		]);
		expect(h.registry.get(a.name)?.status).toBe("live");
		expect(await h.lifecycle.closeAll()).toEqual([{ name: a.name, outcome: "closed", topology: "tab", targetId: a.tabId }]);
		expect(await h.lifecycle.closeAll()).toEqual([]);
	});
});

describe("lifecycle: reads", () => {
	it("a working agent's settle output comes through the visible-screen fallback when agent.read is refused", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const d = await dispatchedTab(h);
		fake.on("agent.read", () => ({ error: { code: "agent_not_idle", message: "agent is working" } }));
		fake.on("pane.read", (req) => ({ result: { type: "pane_read", read: { pane_id: d.paneId, text: " OK (pantalla)", source: req.params.source } } }));
		await h.settled();
		fake.setStatus(d.paneId, "working");
		await h.settled();
		fake.setStatus(d.paneId, "done");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[t-uno] settled (done)\n\nOK (pantalla)");
	});

	it("a refresh error that is not 'sin herdr' is reported through onError, never thrown", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { workspaces: "nope" } } }));
		fake.emitEvent("tab_closed", { type: "tab_closed", tab_id: "wX:t9", workspace_id: "wX" });
		await h.settled();
		expect(h.errors).toHaveLength(1);
		expect((h.errors[0] as Error).message).toMatch(/^herdr-tools: herdr session\.snapshot — respuesta malformada/);
	});
});

// ---- worktree dispatches (#38, spec §5.4/§6.3): the conservative cleanup rides settle, gone, close and shutdown ----

/** A real temporary repo with one commit; its dispatch worktrees go to `<base>/.hd-worktrees/<name>` (removed with the base). */
function wtRepo(): { repo: string; base: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr-wt-lifecycle-"));
	wtDirs.push(base);
	const repo = join(base, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "README.md"), "repo de prueba\n");
	sh(repo, "init", "-q", "-b", "main");
	sh(repo, "add", "-A");
	sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
	return { repo, base };
}

const wtDirs: string[] = [];
afterEach(() => {
	for (const d of wtDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const hasBranch = (repo: string, branch: string): boolean => sh(repo, "branch", "--list", "--format=%(refname:short)", branch) === branch;

/** A worktree dispatch registered like `herdr_dispatch` does: real worktree through the fake (git on disk), agent started, record with `worktree`. */
async function dispatchedWorktree(h: Harness, opts: { name?: string; keepOpen?: boolean } & { repo: string }): Promise<{ name: string; paneId: string; dir: string; branch: string; workspaceId: string }> {
	const name = opts.name ?? "wt-uno";
	const created = await h.client.createWorktree({ cwd: opts.repo, branch: `hd/${name}`, path: join(dirname(opts.repo), ".hd-worktrees", name), label: name });
	const initial = await h.client.startAgent({ name, kind: "pi", paneId: created.paneId, args: [], timeoutMs: 60_000 });
	h.lifecycle.register({
		record: {
			agent: name,
			taskId: "hd-1",
			topology: "workspace",
			targetId: created.workspaceId,
			paneId: created.paneId,
			tabId: created.tabId,
			workspaceId: created.workspaceId,
			cwd: created.worktree.path,
			keepOpen: opts.keepOpen ?? false,
			createdAt: 0,
			kind: "pi",
			title: "responde solo OK",
			worktree: { repo: opts.repo, dir: created.worktree.path, branch: created.worktree.branch },
			setupCommand: "npm ci",
		},
		initial,
	});
	return { name, paneId: created.paneId, dir: created.worktree.path, branch: created.worktree.branch, workspaceId: created.workspaceId };
}

/** working → done through the feed, as a real settle arrives. */
async function settleThroughFeed(h: Harness, paneId: string): Promise<LifecycleNotification[]> {
	await h.feed.start();
	await h.settled();
	fake!.setStatus(paneId, "working");
	await h.settled();
	fake!.setStatus(paneId, "done");
	const notes = await h.until(1);
	await h.settled();
	return notes;
}

describe("lifecycle with worktrees (#38): conservative cleanup", () => {
	it("settle sin keepOpen de un worktree limpio y fusionado → worktree.remove sin force + branch -d (el workspace se va con él), record cerrado, el evento lo confirma", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n).toMatchObject({ kind: "settled", agent: d.name, state: "done", keepOpen: false });
		expect(n?.content).toBe(`[wt-uno] settled (done)\n\nOK\n\nworktree ${d.dir} y rama ${d.branch} eliminados`);
		expect(fake.requests.filter((r) => r.method === "worktree.remove").map((r) => r.params)).toEqual([{ workspace_id: d.workspaceId }]);
		expect(fake.requests.some((r) => r.method === "workspace.close")).toBe(false); // gone with the worktree: nothing left to close
		expect(existsSync(d.dir)).toBe(false);
		expect(hasBranch(repo, d.branch)).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("settle de un worktree SUCIO → se conservan directorio y rama, el workspace se cierra igual, el evento lo dice con el motivo", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		writeFileSync(join(d.dir, "wip.txt"), "a medias\n");
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toBe(`[wt-uno] settled (done)\n\nOK\n\nworktree ${d.dir} conservado: tiene cambios sin commitear (dirty: ?? wip.txt) — revisalos a mano`);
		expect(fake.requests.some((r) => r.method === "worktree.remove")).toBe(false);
		expect(fake.requests.filter((r) => r.method === "workspace.close").map((r) => r.params)).toEqual([{ workspace_id: d.workspaceId }]);
		expect(existsSync(join(d.dir, "wip.txt"))).toBe(true);
		expect(hasBranch(repo, d.branch)).toBe(true);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("settle de un worktree SUCIO cuyo workspace no se puede cerrar → el evento trae la nota del worktree Y la del close; sigue vivo", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		writeFileSync(join(d.dir, "wip.txt"), "a medias\n");
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toMatch(/\n\nworktree .* conservado: tiene cambios sin commitear \(dirty: \?\? wip\.txt\) — revisalos a mano\n\n⚠ close de workspace w3 falló: herdr workspace\.close: internal_error — boom — el despacho sigue vivo: ciérralo con herdr_close$/);
		expect(h.registry.get(d.name)?.status).toBe("live");
	});

	it("herdr_close de un worktree SUCIO cuyo close falla → close-failed con la nota del worktree (no se pierde lo que pasó con él)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		writeFileSync(join(d.dir, "wip.txt"), "a medias\n");
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		expect(await h.lifecycle.close(d.name)).toEqual({
			name: d.name,
			outcome: "close-failed",
			error: "herdr workspace.close: internal_error — boom",
			notes: [`worktree ${d.dir} conservado: tiene cambios sin commitear (dirty: ?? wip.txt) — revisalos a mano`],
		});
		expect(h.registry.get(d.name)?.status).toBe("live");
	});

	it("settle de un worktree limpio con la rama SIN fusionar → se conservan, el workspace se cierra, el evento lo dice", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		writeFileSync(join(d.dir, "feature.txt"), "en la rama\n");
		sh(d.dir, "add", "-A");
		sh(d.dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "trabajo");
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toBe(`[wt-uno] settled (done)\n\nOK\n\nworktree ${d.dir} conservado: la rama ${d.branch} tiene commits sin fusionar en HEAD de ${repo} — revísala a mano`);
		expect(fake.requests.some((r) => r.method === "worktree.remove")).toBe(false);
		expect(fake.requests.filter((r) => r.method === "workspace.close")).toHaveLength(1);
		expect(existsSync(d.dir)).toBe(true);
		expect(hasBranch(repo, d.branch)).toBe(true);
	});

	it("keepOpen: nada se limpia ni se cierra (el worktree es del agente mientras siga abierto)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo, keepOpen: true });
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toMatch(/^\[wt-uno\] settled \(done\)\n\nOK\n\n\(keepOpen: el pane queda abierto/);
		expect(existsSync(d.dir)).toBe(true);
		expect(hasBranch(repo, d.branch)).toBe(true);
		expect(fake.requests.some((r) => r.method === "worktree.remove" || r.method === "workspace.close")).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("live");
	});

	it("gone (el workspace desaparece) → el mismo cleanup conservador, sin close (no queda nada que cerrar); el evento lleva la nota", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo });
		await h.feed.start();
		await h.settled();
		fake.removePane(d.paneId);
		const [n] = await h.until(1);
		await h.settled();
		expect(n).toMatchObject({ kind: "gone", agent: d.name });
		expect(n?.content).toBe(`[wt-uno] gone — pane cerrado. El despacho queda cerrado.\n\nworktree ${d.dir} y rama ${d.branch} eliminados`);
		expect(fake.requests.some((r) => r.method === "workspace.close")).toBe(false);
		expect(existsSync(d.dir)).toBe(false);
		expect(hasBranch(repo, d.branch)).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("herdr_close manual de un despacho con worktree → cleanup + close del workspace; idempotente", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const d = await dispatchedWorktree(h, { repo, keepOpen: true });
		expect(await h.lifecycle.close(d.name)).toEqual({ name: d.name, outcome: "closed", topology: "workspace", targetId: d.workspaceId, notes: [`worktree ${d.dir} y rama ${d.branch} eliminados`] });
		expect(existsSync(d.dir)).toBe(false);
		expect(hasBranch(repo, d.branch)).toBe(false);
		expect(h.registry.get(d.name)?.status).toBe("closed");
		expect(await h.lifecycle.close(d.name)).toEqual({ name: d.name, outcome: "already-closed" });
	});

	it("closeAll (shutdown quit/new) → cada despacho con worktree se limpia y se cierra; un worktree sucio se conserva y su workspace se cierra igual", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, { cleanupWorktree: true });
		const a = await dispatchedWorktree(h, { repo, name: "wt-limpio" });
		const b = await dispatchedWorktree(h, { repo, name: "wt-sucio" });
		writeFileSync(join(b.dir, "wip.txt"), "a medias\n");
		const outcomes = await h.lifecycle.closeAll();
		expect(outcomes.map((o) => [o.name, o.outcome])).toEqual([
			["wt-limpio", "closed"],
			["wt-sucio", "closed"],
		]);
		expect(outcomes[1]).toMatchObject({ notes: [`worktree ${b.dir} conservado: tiene cambios sin commitear (dirty: ?? wip.txt) — revisalos a mano`] });
		expect(existsSync(a.dir)).toBe(false);
		expect(hasBranch(repo, a.branch)).toBe(false);
		expect(existsSync(join(b.dir, "wip.txt"))).toBe(true);
		expect(hasBranch(repo, b.branch)).toBe(true);
		expect(fake.requests.filter((r) => r.method === "workspace.close").map((r) => r.params)).toEqual([{ workspace_id: b.workspaceId }]);
		expect(h.registry.live()).toEqual([]);
	});

	it("dos cierres solapados del mismo despacho (herdr_close + closeAll) → UNA sola limpieza: sin doble cleanup sobre el mismo worktree ni nota falsa de estado ilegible", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const h = harness(fake, {
			cleanup: async (rec) => {
				calls++;
				await gate; // the cleanup of the first close is in flight when the second arrives
				return cleanupWorktree({ client: h.client, git: gitRunner }, rec);
			},
		});
		const d = await dispatchedWorktree(h, { repo, keepOpen: true });
		const first = h.lifecycle.close(d.name);
		const second = h.lifecycle.closeAll();
		// synchronous up to the gate: the second close joined the first one's cleanup instead of starting its own
		expect(calls).toBe(1);
		release();
		const [a, [b]] = await Promise.all([first, second]);
		const closed = { name: d.name, outcome: "closed", topology: "workspace", targetId: d.workspaceId, notes: [`worktree ${d.dir} y rama ${d.branch} eliminados`] };
		expect(a).toEqual(closed);
		expect(b).toEqual(closed);
		expect(fake.requests.filter((r) => r.method === "worktree.remove")).toHaveLength(1);
		expect(existsSync(d.dir)).toBe(false);
	});

	it("un cleanup que lanza nunca tumba el settle: viaja como nota y el workspace se cierra como siempre", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake, {
			cleanupWorktree: true,
			cleanup: async () => {
				throw new Error("git falló");
			},
		});
		const d = await dispatchedWorktree(h, { repo });
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toBe(`[wt-uno] settled (done)\n\nOK\n\n⚠ cleanup del worktree ${d.dir} falló: git falló`);
		expect(fake.requests.filter((r) => r.method === "workspace.close").map((r) => r.params)).toEqual([{ workspace_id: d.workspaceId }]);
		expect(h.registry.get(d.name)?.status).toBe("closed");
	});

	it("sin el cleanup cableado, un despacho con worktree se cierra como hoy (workspace.close) y el evento no habla del worktree", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const { repo } = wtRepo();
		const h = harness(fake);
		const d = await dispatchedWorktree(h, { repo });
		const [n] = await settleThroughFeed(h, d.paneId);
		expect(n?.content).toBe("[wt-uno] settled (done)\n\nOK");
		expect(fake.requests.filter((r) => r.method === "workspace.close")).toHaveLength(1);
		expect(existsSync(d.dir)).toBe(true);
	});
});
