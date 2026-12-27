import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { DISPATCH_NOTE_TYPE } from "../index.ts";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { defaultWatchLabel, unwatch, watch } from "../src/intents/watch.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import type { AgentStatus } from "../src/herdr-types.ts";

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
	/** Waits until the notifications reach `count`, or times out. */
	until(count: number, timeoutMs?: number): Promise<LifecycleNotification[]>;
	/**
	 * Call it in the SAME tick as the signal that asks for a snapshot re-read (a `fake.setStatus`, a
	 * watch added…): waits until that signal became a `session.snapshot` request and the read's
	 * transitions are handled. No fixed sleep: the debounce may take any time under load.
	 */
	settled(): Promise<void>
	/** Awaits the refresh cycle in flight, if any, plus the re-reads it asked for. */
	drained(): Promise<void>;
}

/** Same wiring as index.ts: lifecycle + registry + one invalidation feed over the fake. */
function harness(server: FakeHerdr): Harness {
	const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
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
	const h: Harness = {
		client,
		registry,
		lifecycle,
		feed,
		notes,
		async until(count, timeoutMs = 2000) {
			const deadline = Date.now() + timeoutMs;
			while (notes.length < count) {
				if (Date.now() > deadline) throw new Error(`timeout: ${notes.length}/${count} notifications (${notes.map((n) => n.kind).join(",")})`);
				await new Promise((r) => setTimeout(r, 10));
			}
			return notes.slice(0, count);
		},
		async settled() {
			const reads = () => server.requests.filter((r) => r.method === "session.snapshot").length;
			const before = reads();
			await waitUntil(() => reads() > before, "the debounced snapshot read");
			await h.drained();
		},
		async drained() {
			while (pending) {
				const current = pending;
				pending = undefined;
				await current;
			}
		},
	};
	return h;
}

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
async function waitUntil(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Every mutation of a pane the fake received: what a watcher must NEVER cause. */
function closeRequests(server: FakeHerdr): string[] {
	return server.requests.filter((r) => r.method === "tab.close" || r.method === "pane.close" || r.method === "workspace.close").map((r) => r.method);
}

/** `herdr_watch` with the session's deps (this pi lives in `w1:p1`). */
function watchDeps(h: Harness) {
	return { lifecycle: h.lifecycle, registry: h.registry, env: IN_HERDR };
}

describe("herdr_watch", () => {
	it("working → idle: `[label] settled (idle)` arrives with the clean output, and the watch ends", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const result = await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando pi nyx (beta, w2:p1)");
		// watched: its pane's status is subscribed, and the first refresh sees nothing new
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		expect(h.notes).toEqual([]);
		fake.setStatus("w2:p1", "working");
		await h.settled();
		expect(h.notes).toEqual([]);
		fake.setStatus("w2:p1", "idle");
		const [n] = await h.until(1);
		await h.drained();
		expect(n?.content).toBe("[pi nyx] settled (idle)\n\nlisto\nsin warnings");
		expect(h.lifecycle.watchedPaneIds()).toEqual([]);
		expect(fake.requests.map((r) => r.method)).toContain("agent.get"); // anti-blip verification
		expect(closeRequests(fake)).toEqual([]);
	});

	it("keep: true → the settle carries the keep note, the watch stays, and a second round settles again", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const result = await watch(h.client, { targets: ["beta"], keep: true, label: "nyx" }, watchDeps(h));
		expect(result.text).toBe("Vigilando nyx (beta, w2:p1), keep");
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		fake.setStatus("w2:p1", "done");
		const [first] = await h.until(1);
		await h.drained();
		const keepNote = "(keep: sigue vigilado — recibirás cada settle; herdr_unwatch para dejar de vigilar)";
		expect(first?.content).toBe(`[nyx] settled (done)\n\nlisto\nsin warnings\n\n${keepNote}`);
		expect(h.lifecycle.watches().map((w) => w.paneId)).toEqual(["w2:p1"]);
		fake.setStatus("w2:p1", "working");
		await h.settled();
		fake.setStatus("w2:p1", "idle");
		const [, second] = await h.until(2);
		expect(second?.content).toBe(`[nyx] settled (idle)\n\nlisto\nsin warnings\n\n${keepNote}`);
		expect(closeRequests(fake)).toEqual([]);
	});

	it("working → blocked: `[label] blocked` arrives with its last clean lines; the pane is untouched and the watch goes on", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		fake.setStatus("w2:p1", "blocked");
		const [n] = await h.until(1);
		await h.drained();
		expect(n?.content).toBe("[pi nyx] blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo.\n\nlisto\nsin warnings");
		expect(closeRequests(fake)).toEqual([]); // blocked never closes
		expect(h.lifecycle.watches().map((w) => w.paneId)).toEqual(["w2:p1"]);
		// unblocked by a human → it works and settles: the watch ends
		fake.setStatus("w2:p1", "working");
		await h.settled();
		fake.setStatus("w2:p1", "idle");
		await h.until(2);
		expect(h.notes[1]?.kind).toBe("settled");
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("the pane closes by hand → `[label] gone — pane cerrado`, the watch ends, nothing is closed by us", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.removePane("w2:p1");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[pi nyx] gone — pane cerrado. La vigilancia termina.");
		await h.drained();
		expect(h.lifecycle.watches()).toEqual([]);
		expect(closeRequests(fake)).toEqual([]);
		expect(h.notes).toHaveLength(1);
	});

	it("the agent exits but the pane stays → `[label] gone — agente ausente`, the watch ends", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.removeAgent("w2:p1");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[pi nyx] gone — agente ausente. La vigilancia termina.");
		expect(h.lifecycle.watches()).toEqual([]);
		expect(closeRequests(fake)).toEqual([]); // gone never closes (its twin "pane cerrado" says the same)
	});

	it("no target matches an agent → error naming them and the available agents; nothing is watched", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const available = "Disponibles: alpha (w1:p1, pi, working), beta (w2:p1, pi, idle), w2:p2 (claude, done, sin nombre)";
		await expect(watch(h.client, { targets: ["ghost", "w9:p9"] }, watchDeps(h))).rejects.toThrow(`herdr-tools: herdr_watch targets — no encontrados: ghost, w9:p9. ${available}`);
		// a pane that exists but carries no agent is not watchable either
		await expect(watch(h.client, { targets: ["w1:p2"] }, watchDeps(h))).rejects.toThrow(`herdr-tools: herdr_watch targets — no encontrados: w1:p2. ${available}`);
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("mixed: the targets that exist are watched, and the answer names the ones that do not plus the available agents (there was an effect: no throw)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const result = await watch(h.client, { targets: ["beta", "ghost"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando pi nyx (beta, w2:p1)\nNo encontrados: ghost. Disponibles: alpha (w1:p1, pi, working), beta (w2:p1, pi, idle), w2:p2 (claude, done, sin nombre)");
		expect(result.notFound).toEqual(["ghost"]);
		expect(h.lifecycle.watches().map((w) => w.paneId)).toEqual(["w2:p1"]);
	});

	/** A dispatch of this session on a new tab, registered like herdr_dispatch does. */
	async function ownDispatch(h: Harness, opts: { name: string; register: boolean }): Promise<string> {
		const created = await h.client.createTab({ cwd: "/tmp", label: opts.name, workspaceId: "w1" });
		const initial = await h.client.startAgent({ name: opts.name, kind: "pi", paneId: created.paneId, args: [], timeoutMs: 60_000 });
		if (opts.register) {
			h.lifecycle.register({
				record: { agent: opts.name, taskId: "hd-1", topology: "tab", targetId: created.tabId, paneId: created.paneId, tabId: created.tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: true, createdAt: 0, kind: "pi", title: "x" },
				initial,
			});
		} else {
			h.registry.reserveName(opts.name); // a dispatch in flight: started, not yet registered
		}
		return created.paneId;
	}

	it("a dispatch of this session is refused, by name and by pane_id: it already notifies; refused before any watch is added", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const paneId = await ownDispatch(h, { name: "t-uno", register: true });
		const error = `herdr-tools: herdr_watch targets — t-uno (${paneId}) es un despacho de esta sesión: ya recibes sus eventos (settled/blocked/gone); vigila solo agentes ajenos`;
		await expect(watch(h.client, { targets: ["t-uno"] }, watchDeps(h))).rejects.toThrow(error);
		await expect(watch(h.client, { targets: [paneId] }, watchDeps(h))).rejects.toThrow(error);
		await expect(watch(h.client, { targets: ["beta", "t-uno"] }, watchDeps(h))).rejects.toThrow(error); // even mixed: nothing is watched
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("a name reserved by a dispatch in flight is refused like a live one (it will notify)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const paneId = await ownDispatch(h, { name: "t-dos", register: false });
		await expect(watch(h.client, { targets: ["t-dos"] }, watchDeps(h))).rejects.toThrow(`herdr-tools: herdr_watch targets — t-dos (${paneId}) es un despacho de esta sesión`);
	});

	it("this session's own pane is refused, by name and by pane_id: watching itself would hand it its own settles as events", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const error = "herdr-tools: herdr_watch targets — alpha (w1:p1) es tu propio panel: vigilarte a ti mismo te haría recibir tus propios settles como eventos; vigila solo agentes ajenos";
		await expect(watch(h.client, { targets: ["alpha"] }, watchDeps(h))).rejects.toThrow(error);
		await expect(watch(h.client, { targets: ["w1:p1"] }, watchDeps(h))).rejects.toThrow(error);
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("anti-blip (#34) applies to watches: the snapshot says idle but `agent.get` still says working → suppressed, still watched; the real settle arrives later", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		// herdr answers agent.get with "working" while the snapshot already said idle
		fake.on("agent.get", () => ({ result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "working", name: "beta" } } }));
		fake.setStatus("w2:p1", "idle");
		await h.settled();
		expect(h.notes).toEqual([]);
		expect(h.lifecycle.watches().map((w) => w.paneId)).toEqual(["w2:p1"]);
		// herdr tells the truth again: the next settle goes through
		fake.on("agent.get", () => ({ result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "idle", name: "beta" } } }));
		fake.setStatus("w2:p1", "working");
		await h.settled();
		fake.setStatus("w2:p1", "idle");
		await h.until(1);
		expect(h.notes[0]?.kind).toBe("settled");
	});

	it("an agent that is already blocked when watched notifies at once, with its last clean lines (nothing closed)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		fake.setStatus("w2:p1", "blocked"); // blocked before anybody watched it
		const result = await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando pi nyx (beta, w2:p1)");
		expect(h.notes.map((n) => n.kind)).toEqual(["blocked"]);
		expect(h.notes[0]?.content).toBe("[pi nyx] blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo.\n\nlisto\nsin warnings");
		expect(closeRequests(fake)).toEqual([]);
		expect(h.lifecycle.watches().map((w) => w.paneId)).toEqual(["w2:p1"]);
	});

	const invalid: [string, Record<string, unknown>, RegExp][] = [
		["sin targets", {}, /^herdr-tools: herdr_watch targets — vacío — pasa nombres de agentes o pane_ids \(w1:p2\)$/],
		["targets vacío", { targets: [] }, /^herdr-tools: herdr_watch targets — vacío — pasa nombres de agentes o pane_ids \(w1:p2\)$/],
		["keep no booleano", { targets: ["beta"], keep: "yes" }, /^herdr-tools: herdr_watch keep — debe ser true o false \(recibido "yes"\)$/],
		["label no texto", { targets: ["beta"], label: 42 }, /^herdr-tools: herdr_watch label — debe ser un texto \(recibido 42\)$/],
		["label en blanco", { targets: ["beta"], label: "   " }, /^herdr-tools: herdr_watch label — vacío — pasa un texto o omítelo para usar el del agente$/],
	];
	for (const [name, args, error] of invalid) {
		it(`${name} → error claro, NADA vigilado y el snapshot ni se pide`, async () => {
			fake = await startFakeHerdr();
			const h = harness(fake);
			await expect(watch(h.client, args, watchDeps(h))).rejects.toThrow(error);
			expect(h.lifecycle.watches()).toEqual([]);
			expect(fake.requests.some((r) => r.method === "session.snapshot")).toBe(false);
		});
	}

	it("an unnamed agent is watched by its pane_id and its notices use the default label `<kind> <basename(cwd)>`", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		const result = await watch(h.client, { targets: ["w2:p2"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando claude nyx (w2:p2)");
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p2"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p2", "working");
		await h.settled();
		fake.setStatus("w2:p2", "idle");
		const [n] = await h.until(1);
		expect(n?.content).toBe("[claude nyx] settled (idle)\n\ndone");
	});

	it("the same pane named twice (by name and by pane_id) is ONE watch", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		const result = await watch(h.client, { targets: ["beta", "w2:p1"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando pi nyx (beta, w2:p1)");
		expect(result.watching).toHaveLength(1);
		expect(h.lifecycle.watches()).toHaveLength(1);
	});

	it("unwatch while that pane's settle is in flight (its verification held by herdr): the notice being prepared is dropped too", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		// herdr takes its time to answer the anti-blip verification of the settle
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		fake.on("agent.get", async () => {
			await gate;
			return { result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "idle", name: "beta" } } };
		});
		fake.setStatus("w2:p1", "idle");
		await waitUntil(() => fake!.requests.some((r) => r.method === "agent.get"), "the held verification");
		await unwatch(h.client, { targets: ["beta"] }, { lifecycle: h.lifecycle });
		release();
		await h.drained();
		expect(h.notes).toEqual([]);
	});

	it("re-watching the same pane while its settle is in flight: the old watch's notice is dropped, the new watch survives", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"], label: "old" }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		fake.on("agent.get", async () => {
			await gate;
			return { result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "idle", name: "beta" } } };
		});
		fake.setStatus("w2:p1", "idle");
		await waitUntil(() => fake!.requests.some((r) => r.method === "agent.get"), "the held verification");
		await watch(h.client, { targets: ["beta"], label: "new" }, watchDeps(h)); // replaces the watch on that pane
		release();
		await h.drained();
		expect(h.notes).toEqual([]);
		expect(h.lifecycle.watches().map((w) => w.label)).toEqual(["new"]);
	});

	it("re-watched while its settle's verification is in flight: the stale settle writes no baseline, so the NEW watch still gets its own settle", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"], label: "old" }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		fake.on("agent.get", async () => {
			await gate;
			return { result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "idle", name: "beta" } } };
		});
		fake.setStatus("w2:p1", "idle"); // the old watch's settle: its verification is held by herdr
		await waitUntil(() => fake!.requests.some((r) => r.method === "agent.get"), "the held verification");
		// meanwhile: a new turn starts, the pane is watched again (baseline: working), and the turn ends
		fake.setStatus("w2:p1", "working");
		await watch(h.client, { targets: ["beta"], label: "new" }, watchDeps(h));
		fake.setStatus("w2:p1", "idle");
		release();
		const [n] = await h.until(1);
		await h.drained();
		expect(h.notes).toHaveLength(1);
		expect(n?.content).toMatch(/^\[new\] settled \(idle\)\n\nlisto\nsin warnings$/);
	});

	it("unwatch while its blocked notice is being read (agent.read held by herdr): no notice arrives", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		await h.settled();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		fake.on("agent.read", async () => {
			await gate; // the blocked notice is being read: herdr takes its time
			return { result: { type: "pane_read", read: { pane_id: "w2:p1", text: " listo", source: "recent_unwrapped" } } };
		});
		fake.setStatus("w2:p1", "blocked");
		await waitUntil(() => fake!.requests.some((r) => r.method === "agent.read"), "the held read");
		await unwatch(h.client, { targets: ["beta"] }, { lifecycle: h.lifecycle });
		release();
		await h.drained();
		expect(h.notes).toEqual([]);
	});

	it("an explicit label that would name more than one agent is an error BEFORE anything is watched (a label is for one agent)", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await expect(watch(h.client, { targets: ["beta", "w2:p2"], label: "ajeno" }, watchDeps(h))).rejects.toThrow(
			/^herdr-tools: herdr_watch label — "ajeno" nombraría a 2 agentes: beta \(w2:p1\), w2:p2; un label es para un agente: pasa un solo target u omite label$/,
		);
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("two targets of ONE call whose default label is the same: their notices say who is who in the header, nothing else changes", async () => {
		fake = await startFakeHerdr();
		const snap = sampleSnapshot();
		snap.agents = snap.agents.map((a) => (a.pane_id === "w2:p2" ? { ...a, agent: "pi" } : a)); // same kind + cwd basename as beta → both `pi nyx`
		fake.setSnapshot(snap);
		const h = harness(fake);
		await h.feed.start();
		const result = await watch(h.client, { targets: ["beta", "w2:p2"] }, watchDeps(h));
		expect(result.text).toBe("Vigilando pi nyx (beta, w2:p1)\nVigilando pi nyx (w2:p2)"); // the answer already names both
		await waitUntil(() => fake!.subscriptions.flat().filter((s) => s.pane_id).length === 2, "both status subscriptions");
		await h.drained();
		fake.setStatus("w2:p1", "working");
		fake.setStatus("w2:p2", "working");
		await h.settled();
		fake.setStatus("w2:p1", "idle");
		fake.setStatus("w2:p2", "idle");
		const notes = await h.until(2);
		expect(notes.map((n) => n.content.split("\n")[0])).toEqual(["[pi nyx (beta)] settled (idle)", "[pi nyx (w2:p2)] settled (idle)"]);
	});

	/** Three foreign agents: gamma (a pi on the bare pane w1:p2), beta and the unnamed claude. */
	function threeForeign(gammaStatus: AgentStatus) {
		const snap = sampleSnapshot();
		snap.agents.push({ ...snap.agents[1]!, name: "gamma", pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1", cwd: "/home/kx/dev/gamma", agent_status: gammaStatus, title: null });
		snap.panes.find((p) => p.pane_id === "w1:p2")!.agent = "pi";
		return snap;
	}

	it("ONE resubscription per call, not one per target — even with a herdr round trip between targets (herdr_watch with 3, then herdr_unwatch of all)", async () => {
		// gamma is already blocked: its notice reads the agent (a round trip) before the next target is applied.
		fake = await startFakeHerdr({ snapshot: threeForeign("blocked") });
		const h = harness(fake);
		await h.feed.start();
		const subscribes = () => fake!.requests.filter((r) => r.method === "events.subscribe").length;
		const carries = (n: number) => fake!.subscriptions.some((subs) => subs.filter((s) => s.pane_id !== undefined).length === n);
		await h.drained();
		const base = subscribes();
		await watch(h.client, { targets: ["gamma", "beta", "w2:p2"] }, watchDeps(h));
		expect(h.notes.map((n) => n.kind)).toEqual(["blocked"]);
		await waitUntil(() => carries(3), "the subscription carrying the 3 watched panes");
		await h.drained();
		expect(subscribes()).toBe(base + 1);
		await unwatch(h.client, {}, { lifecycle: h.lifecycle });
		await waitUntil(() => carries(0), "the subscription without watched panes");
		await h.drained();
		expect(subscribes()).toBe(base + 2);
	});


	it("default label without a cwd is the kind alone — no trailing space", () => {
		expect(defaultWatchLabel({ ...sampleSnapshot().agents[1]!, cwd: null })).toBe("pi");
	});
});

describe("herdr_unwatch", () => {
	it("by name or pane_id: one line per target, and a target that was not watched is named as such", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await watch(h.client, { targets: ["beta", "w2:p2"] }, watchDeps(h)); // a named agent and an unnamed one
		const text = await unwatch(h.client, { targets: ["beta", "w2:p2", "alpha"] }, { lifecycle: h.lifecycle });
		expect(text).toBe("Sin vigilar: pi nyx (beta, w2:p1)\nSin vigilar: claude nyx (w2:p2)\nalpha no era vigilado");
		expect(h.lifecycle.watches()).toEqual([]);
	});

	it("without targets: every watch ends; with nothing watched it says so", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await watch(h.client, { targets: ["beta", "w2:p2"] }, watchDeps(h)); // a named agent and an unnamed one
		expect(await unwatch(h.client, {}, { lifecycle: h.lifecycle })).toBe("Sin vigilar: pi nyx (beta, w2:p1)\nSin vigilar: claude nyx (w2:p2)");
		expect(await unwatch(h.client, {}, { lifecycle: h.lifecycle })).toBe("No hay vigilados.");
	});

	it("after unwatch not a single notification of that pane arrives, and its status subscription is gone", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await h.feed.start();
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await waitUntil(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the status subscription of the watched pane");
		await unwatch(h.client, { targets: ["beta"] }, { lifecycle: h.lifecycle });
		// The cause, on herdr's side: that pane's status is no longer subscribed, so no event of it can arrive.
		await waitUntil(() => fake!.subscriptions.length === 1 && !fake!.subscriptions[0]!.some((s) => s.pane_id === "w2:p1"), "the subscription without the pane");
		fake.setStatus("w2:p1", "working");
		fake.setStatus("w2:p1", "idle");
		// A NEGATIVE assertion needs a window: every debounce still pending (the resubscription's read
		// included) fires and is handled well inside six periods — then nothing may have arrived.
		await new Promise((r) => setTimeout(r, 60));
		await h.drained();
		expect(h.notes).toEqual([]);
	});

	it("an empty targets list is not \"all\": it is an error that says how to ask for all", async () => {
		fake = await startFakeHerdr();
		const h = harness(fake);
		await watch(h.client, { targets: ["beta"] }, watchDeps(h));
		await expect(unwatch(h.client, { targets: [] }, { lifecycle: h.lifecycle })).rejects.toThrow(/^herdr-tools: herdr_unwatch targets — vacío — omite targets para retirar todos$/);
		expect(h.lifecycle.watches()).toHaveLength(1);
	});
});

// ---- extension glue (index.ts): the only place that imports pi ----

interface Registered {
	name: string;
	description: string;
	parameters: { $id?: string; required?: string[]; properties: Record<string, unknown> };
	execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
}
interface Sent {
	message: { customType: string; content: string; display?: boolean; details?: Record<string, unknown> };
	options: { triggerTurn?: boolean } | undefined;
}

/** Structural stand-in for the pi API surface the watch tools use; kept local on purpose, not tests/fake-pi.ts (the index and machine tests' one). */
function fakePi() {
	const tools = new Map<string, Registered>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
	const sent: Sent[] = [];
	const pi = {
		registerTool: (tool: Registered) => void tools.set(tool.name, tool),
		// `/herdr` (#39): registered and ignored here, these tests only exercise the watch tools
		registerCommand: () => {},
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => void handlers.set(event, handler),
		sendMessage: (message: Sent["message"], options?: { triggerTurn?: boolean }) => void sent.push({ message, options }),
		// The registry store (#36): nothing is dispatched in these tests, so nothing is ever appended.
		appendEntry: () => {},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		sent,
		// `session_start` reads the session branch (#36): an empty session here.
		emit: (event: string) => handlers.get(event)!({}, { sessionManager: { getBranch: () => [] } }),
	};
}

/** A temporary pi agent dir per test file run: the real user's config is never read by a test (#39). */
const AGENT_DIR = mkdtempSync(join(tmpdir(), "herdr-watch-"));
afterAll(() => rmSync(AGENT_DIR, { recursive: true, force: true }));
/** Same seams as tests/dispatch.test.ts: this extension's entry points nowhere, so nothing of the real one is injected. */
const AGENT = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts") };

function inHerdr(server: FakeHerdr) {
	const f = fakePi();
	extension(f.pi, { env: { ...IN_HERDR, HOME: "/home/kx", HERDR_SOCKET_PATH: server.socketPath }, cwd: "/tmp", ...AGENT });
	return f;
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

/**
 * The extension's feed debounces with the production 50 ms (not injectable here). Waits for the
 * signal to become a snapshot read, then for one more herdr round trip: by the time herdr has
 * answered that later request, the read's transitions are handled (its answer arrived first).
 */
async function afterRefresh(f: ReturnType<typeof fakePi>, server: FakeHerdr): Promise<void> {
	const reads = () => server.requests.filter((r) => r.method === "session.snapshot").length;
	const before = reads();
	await until(() => reads() > before, "the debounced snapshot read");
	await f.tools.get("herdr_status")!.execute("probe", { lines: 0 });
}

describe("extension glue: herdr_watch / herdr_unwatch", () => {
	it("registers both tools with their schemas and model-facing descriptions", () => {
		const f = fakePi();
		extension(f.pi, { env: {}, ...AGENT });
		const w = f.tools.get("herdr_watch")!;
		expect(w.parameters).toMatchObject({ $id: "HerdrWatchParams", required: ["targets"] });
		expect(Object.keys(w.parameters.properties).sort()).toEqual(["keep", "label", "targets"]);
		expect(w.description).toMatch(/settled \(idle\|done\)/);
		expect(w.description).toMatch(/Si ya está idle\|done no avisa nada hasta que trabaje y asienta\./);
		const u = f.tools.get("herdr_unwatch")!;
		expect(u.parameters).toMatchObject({ $id: "HerdrUnwatchParams" });
		expect(u.parameters.required).toBeUndefined();
	});

	it("a watched agent's settle arrives as a turn-triggering message whose details name the watch", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		const res = await f.tools.get("herdr_watch")!.execute("c1", { targets: ["beta"] });
		expect(res.content[0]?.text).toBe("Vigilando pi nyx (beta, w2:p1)");
		expect(res.details).toEqual({ watching: [{ label: "pi nyx", agent: "beta", paneId: "w2:p1", keep: false }], notFound: [] });
		await until(() => fake!.subscriptions.flat().some((s) => s.pane_id === "w2:p1"), "the watched pane's status subscription");
		fake.setStatus("w2:p1", "working");
		await afterRefresh(f, fake);
		expect(f.sent).toEqual([]);
		fake.setStatus("w2:p1", "idle");
		await until(() => f.sent.length === 1, "the settle message");
		expect(f.sent[0]?.message).toEqual({
			customType: DISPATCH_NOTE_TYPE,
			content: "[pi nyx] settled (idle)\n\nlisto\nsin warnings",
			display: true,
			details: { watch: true, label: "pi nyx", agent: "beta", paneId: "w2:p1", kind: "settled", state: "idle", keep: false },
		});
		expect(f.sent[0]?.options).toEqual({ triggerTurn: true });
	});

	it("herdr_status marks the watched agents — `(vigilado)`, or `(vigilado, keep)` — and nothing else", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		await f.tools.get("herdr_watch")!.execute("c1", { targets: ["beta"] });
		await f.tools.get("herdr_watch")!.execute("c2", { targets: ["w2:p2"], keep: true });
		const text = (await f.tools.get("herdr_status")!.execute("c3", { lines: 0 })).content[0]?.text ?? "";
		expect(text).toContain("● beta pi w2:p1 idle ~/dev/nyx (vigilado)\n");
		expect(text).toContain("● w2:p2 claude done ~/dev/nyx (vigilado, keep)"); // last line of the tree
		expect(text).toContain('● alpha pi w1:p1 working ~/dev/pi-herdr "ticket #33"\n'); // not watched: no mark
	});

	it("session_shutdown releases the watches: nothing is closed, no message, and herdr_status no longer marks them", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		await f.tools.get("herdr_watch")!.execute("c1", { targets: ["beta"], keep: true });
		await f.emit("session_shutdown");
		expect(closeRequests(fake)).toEqual([]);
		expect(f.sent).toEqual([]);
		const text = (await f.tools.get("herdr_status")!.execute("c2", { lines: 0 })).content[0]?.text ?? "";
		expect(text).toContain("● beta pi w2:p1 idle ~/dev/nyx\n");
		expect(text).not.toContain("vigilado");
	});


	it("herdr_unwatch → herdr_status no longer marks the agent (AC: aparecen como no vigilados)", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.emit("session_start");
		await f.tools.get("herdr_watch")!.execute("c1", { targets: ["beta"] });
		const status = async () => (await f.tools.get("herdr_status")!.execute("s", { lines: 0 })).content[0]?.text ?? "";
		expect(await status()).toContain("● beta pi w2:p1 idle ~/dev/nyx (vigilado)\n");
		expect((await f.tools.get("herdr_unwatch")!.execute("c2", { targets: ["beta"] })).content[0]?.text).toBe("Sin vigilar: pi nyx (beta, w2:p1)");
		expect(await status()).toContain("● beta pi w2:p1 idle ~/dev/nyx\n");
	});
});

describe("extension glue: sin herdr", () => {
	it("herdr_watch and herdr_unwatch fail with the clear `sin herdr` error like every tool (spec §4)", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" }, ...AGENT });
		await expect(f.tools.get("herdr_watch")!.execute("c1", { targets: ["alpha"] })).rejects.toThrow(/^herdr-tools: sin herdr \(HERDR_ENV ausente\)$/);
		await expect(f.tools.get("herdr_unwatch")!.execute("c2", {})).rejects.toThrow(/^herdr-tools: sin herdr \(HERDR_ENV ausente\)$/);
	});
});
