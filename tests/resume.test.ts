/**
 * #36 — the dispatch registry travels inside the pi session (two custom entries:
 * one when a dispatch opens, one when it closes) and a session start rebuilds it
 * from the branch and reconciles it against herdr before subscribing.
 *
 * The "session file" here is an array the store appends to; the next session
 * start reads that same array, exactly as `sessionManager.getBranch()` would.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrUnavailableError } from "../src/errors.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { dispatch, type DispatchArgs, type DispatchResult } from "../src/intents/dispatch.ts";
import { createLifecycle, type DispatchLifecycle, type LifecycleNotification } from "../src/lifecycle/lifecycle.ts";
import { DISPATCH_CLOSE_TYPE, DISPATCH_RECORD_TYPE, restoreRegistry } from "../src/lifecycle/persist.ts";
import { DispatchRegistry, targetFor, type DispatchRecord, type RegistryStore } from "../src/lifecycle/registry.ts";
import { startSession, type NoticeKind } from "../src/lifecycle/start.ts";
import type { WorktreeCleanup } from "../src/lifecycle/worktree.ts";
import { createInvalidationFeed, GLOBAL_SUBSCRIPTIONS, statusSubscription, type InvalidationFeed } from "../src/state/feed.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { worktreeEnv } from "./worktree-env.ts";

let fake: FakeHerdr | undefined;
const feeds: InvalidationFeed[] = [];
afterEach(async () => {
	for (const feed of feeds.splice(0)) feed.stop();
	await fake?.close();
	fake = undefined;
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

/** A temporary pi agent dir per test (as #39's dispatch tests): the dispatch reads the config there and injects nothing real. */
const AGENT_DIR = mkdtempSync(join(tmpdir(), "herdr-resume-"));
afterAll(() => rmSync(AGENT_DIR, { recursive: true, force: true }));
const AGENT: { agentDir: string; selfExtension: string } = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts") };

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
async function waitUntil(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

interface Entry {
	type: "custom";
	customType: string;
	data: unknown;
}

/** The persisted side of a session: what `pi.appendEntry` wrote, read back by the next start. */
function sessionFile(seed: Entry[] = []) {
	const entries: Entry[] = [...seed];
	// The record is kept BY REFERENCE, like pi's in-memory entry: a store that received the live
	// object would see it flip to `closed` later and the open entry would no longer say `live`.
	const store: RegistryStore = {
		appendOpened: (record) => void entries.push({ type: "custom", customType: DISPATCH_RECORD_TYPE, data: record }),
		appendClosed: (agent) => void entries.push({ type: "custom", customType: DISPATCH_CLOSE_TYPE, data: { agent } }),
	};
	return { entries, store };
}

interface Session {
	client: HerdrClient;
	registry: DispatchRegistry;
	lifecycle: DispatchLifecycle;
	feed: InvalidationFeed;
	notes: LifecycleNotification[];
	/** Visible notices of the start (what pi would show without a turn). */
	notices: { kind: NoticeKind; content: string }[];
	/** What `session_start` does: restore → ping → snapshot/reconcile → subscribe. */
	start(): Promise<void>;
	run(args: DispatchArgs): Promise<DispatchResult>;
	until(count: number): Promise<LifecycleNotification[]>;
	/** After a signal or a (re)subscription: waits for the snapshot read it causes. */
	settled(): Promise<void>;
	/** After a notification: awaits the read it came from. */
	drained(): Promise<void>;
}

function session(
	server: Pick<FakeHerdr, "socketPath" | "requests">,
	file: ReturnType<typeof sessionFile>,
	opts: { cleanupWorktree?: (rec: DispatchRecord) => Promise<WorktreeCleanup>; transport?: Transport } = {},
): Session {
	const socketPath = server.socketPath;
	const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: socketPath }, transport: opts.transport });
	const registry = new DispatchRegistry(file.store);
	const notes: LifecycleNotification[] = [];
	const notices: { kind: NoticeKind; content: string }[] = [];
	const lifecycle = createLifecycle({ client, registry, emit: (n) => notes.push(n), settleLines: 20, onWatchedChanged: () => feed.refresh(), cleanupWorktree: opts.cleanupWorktree });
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
	const h: Session = {
		client,
		registry,
		lifecycle,
		feed,
		notes,
		notices,
		start: () =>
			startSession({
				client,
				registry,
				lifecycle,
				feed,
				branch: file.entries,
				notice: (kind, content) => void notices.push({ kind, content }),
			}),
		run: (args) => dispatch(client, args, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: socketPath }, cwd: "/tmp", ...AGENT, registry, lifecycle, feed, ...worktreeEnv(client) }),
		async until(count) {
			const deadline = Date.now() + 2000;
			while (notes.length < count) {
				if (Date.now() > deadline) throw new Error(`timeout: ${notes.length}/${count} notifications (${notes.map((n) => n.kind).join(",")})`);
				await new Promise((r) => setTimeout(r, 10));
			}
			return notes.slice(0, count);
		},
		/** Right after a signal or a (re)subscription: waits for the debounced snapshot read it causes, then for that read. */
		async settled() {
			const reads = () => server.requests.filter((r) => r.method === "session.snapshot").length;
			const before = reads();
			await waitUntil(() => reads() > before, "the debounced snapshot read");
			await h.drained();
		},
		/** Waits for the snapshot read in flight (the cycle a notification came from), if any. */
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

const opened = (file: ReturnType<typeof sessionFile>) => file.entries.filter((e) => e.customType === DISPATCH_RECORD_TYPE);
const closed = (file: ReturnType<typeof sessionFile>) => file.entries.filter((e) => e.customType === DISPATCH_CLOSE_TYPE);
const closeCalls = (server: FakeHerdr) => server.requests.filter((r) => /^(tab|pane|workspace)\.close$/.test(r.method)).map((r) => r.method);

describe("registry persistence: round trip", () => {
	it("herdr_dispatch → one open entry with every field of the record; the settle that auto-closes → one close entry naming the agent", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile();
		const s = session(fake, file);
		await s.start();
		const before = Date.now();
		const res = await s.run({ task: "responde solo OK" });
		expect(opened(file)).toEqual([
			{
				type: "custom",
				customType: "herdr-dispatch",
				data: { agent: res.agent, taskId: "hd-1", topology: "tab", targetId: res.tabId, paneId: res.paneId, tabId: res.tabId, workspaceId: "w1", cwd: "/tmp", keepOpen: false, createdAt: expect.any(Number), status: "live", kind: "pi", title: "responde solo OK" },
			},
		]);
		const createdAt = (opened(file)[0]?.data as DispatchRecord).createdAt;
		expect(createdAt).toBeGreaterThanOrEqual(before);
		expect(createdAt).toBeLessThanOrEqual(Date.now());
		expect(closed(file)).toEqual([]);

		await s.settled();
		fake.setStatus(res.paneId, "working");
		await s.settled();
		fake.setStatus(res.paneId, "done");
		await s.until(1);
		await s.drained();
		expect(closed(file)).toEqual([{ type: "custom", customType: "herdr-dispatch-close", data: { agent: res.agent } }]);
		// the open entry still says `live`: the store got a copy, not the record that flipped
		expect((opened(file)[0]?.data as DispatchRecord).status).toBe("live");
	});
});

describe("resume: the second session start", () => {
	it("a live record whose agent is still in herdr is watched again: working → done settles, notifies and auto-closes as if nothing had happened", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile();
		const first = session(fake, file);
		await first.start();
		const res = await first.run({ task: "responde solo OK" });
		await first.settled();
		fake.setStatus(res.paneId, "working"); // it was working when the orchestrator died
		await first.settled();
		first.feed.stop();
		expect(opened(file)).toHaveLength(1);

		// --- the orchestrator comes back (new runtime, same session file, same herdr) ---
		const second = session(fake, file);
		await second.start();
		// visible, no turn: the orchestrator learns what is watched again and how it is right now
		expect(second.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: responde-solo (working)." }]);
		expect(second.registry.get(res.agent)).toMatchObject({ status: "live", taskId: "hd-1", paneId: res.paneId });
		expect(second.lifecycle.watchedPaneIds()).toEqual([res.paneId]);
		expect(closeCalls(fake)).toEqual([]);
		await second.settled();
		expect(second.notes).toEqual([]); // its current status is the baseline: nothing to settle yet

		fake.setStatus(res.paneId, "done");
		const [n] = await second.until(1);
		await second.drained();
		expect(n).toMatchObject({ kind: "settled", agent: res.agent, state: "done", keepOpen: false });
		expect(n?.content).toBe("[responde-solo] settled (done)\n\nOK");
		expect(closeCalls(fake)).toEqual(["tab.close"]);
		expect(second.registry.get(res.agent)?.status).toBe("closed");
		expect(closed(file)).toEqual([{ type: "custom", customType: "herdr-dispatch-close", data: { agent: res.agent } }]);
		expect(opened(file)).toHaveLength(1); // re-watching is not a second dispatch
	});

	it("task ids continue after the restored ones: the next dispatch of the resumed session is hd-2, never a restored id again", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile();
		const first = session(fake, file);
		await first.start();
		const a = await first.run({ task: "uno", keepOpen: true });
		const b = await first.run({ task: "dos", keepOpen: true });
		first.feed.stop();
		const second = session(fake, file);
		await second.start();
		const c = await second.run({ task: "tres", keepOpen: true });
		expect([a.taskId, b.taskId, c.taskId]).toEqual(["hd-1", "hd-2", "hd-3"]);
		expect(restoreRegistry(file.entries).records.map((r) => r.taskId)).toEqual(["hd-1", "hd-2", "hd-3"]);
	});
});

/** A dispatch of this session as a previous run wrote it: `beta`, in tab `w2:t1` of the sample snapshot. */
const BETA: DispatchRecord = { agent: "beta", taskId: "hd-1", topology: "tab", targetId: "w2:t1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/tmp", keepOpen: false, createdAt: 1, status: "live", kind: "pi", title: "hace algo" };
const betaEntry = (overrides: Partial<DispatchRecord> = {}): Entry => ({ type: "custom", customType: DISPATCH_RECORD_TYPE, data: { ...BETA, ...overrides } });
const closeEntry = (agent: string): Entry => ({ type: "custom", customType: DISPATCH_CLOSE_TYPE, data: { agent } });
const otherEntry = (customType: string, data: unknown): Entry => ({ type: "custom", customType, data });

describe("reconcile: the agent is gone from herdr", () => {
	const FANTASMA = betaEntry({
		agent: "fantasma",
		paneId: "w9:p9",
		tabId: "w9:t1",
		targetId: "w9:t1",
		workspaceId: "w9",
		taskId: "hd-4",
		worktree: { repo: "/repo", dir: "/repo/.hd-worktrees/fantasma", branch: "hd/fantasma" },
		setupCommand: "pnpm install --frozen-lockfile",
	});
	const kept: WorktreeCleanup = { removed: false, notes: ["worktree /repo/.hd-worktrees/fantasma conservado: unmerged"] };

	it("closed without ONE close call, one close entry; its pending worktree cleanup runs exactly once — a later start never runs it again", async () => {
		fake = await startFakeHerdr();
		const cleanup = vi.fn(async (_rec: DispatchRecord) => kept);
		const file = sessionFile([FANTASMA]);
		const s = session(fake, file, { cleanupWorktree: cleanup });
		await s.start();
		expect(s.registry.get("fantasma")?.status).toBe("closed");
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(cleanup.mock.calls[0]).toEqual([expect.objectContaining({ agent: "fantasma", taskId: "hd-4", worktree: { repo: "/repo", dir: "/repo/.hd-worktrees/fantasma", branch: "hd/fantasma" }, setupCommand: "pnpm install --frozen-lockfile" })]);
		expect(closeCalls(fake)).toEqual([]);
		expect(closed(file)).toEqual([closeEntry("fantasma")]);
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: despachos cerrados al arrancar porque su agente ya no está en herdr: fantasma (worktree /repo/.hd-worktrees/fantasma conservado: unmerged)." }]);
		expect(s.notes).toEqual([]); // nothing that triggers a turn at start
		s.feed.stop();

		const again = session(fake, file, { cleanupWorktree: cleanup });
		await again.start();
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(again.notices).toEqual([]);
		expect(closed(file)).toHaveLength(1);
		again.feed.stop();
	});

	it("a cleanup that fails is a note, and the record closes all the same (no retry on every start)", async () => {
		fake = await startFakeHerdr();
		const cleanup = vi.fn(async () => {
			throw new Error("git falló");
		});
		const file = sessionFile([FANTASMA]);
		const s = session(fake, file, { cleanupWorktree: cleanup });
		await s.start();
		expect(s.registry.get("fantasma")?.status).toBe("closed");
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: despachos cerrados al arrancar porque su agente ya no está en herdr: fantasma (⚠ cleanup del worktree /repo/.hd-worktrees/fantasma falló: git falló)." }]);
		expect(closed(file)).toEqual([closeEntry("fantasma")]);
		s.feed.stop();
		const again = session(fake, file, { cleanupWorktree: cleanup });
		await again.start();
		expect(cleanup).toHaveBeenCalledTimes(1);
		again.feed.stop();
	});

	it("a record without worktree never reaches the cleanup; a record already closed is not touched at all", async () => {
		fake = await startFakeHerdr();
		const cleanup = vi.fn(async () => kept);
		const file = sessionFile([betaEntry({ agent: "pasado", status: "closed" }), closeEntry("pasado"), betaEntry({ agent: "sin-worktree", paneId: "w9:p8", tabId: "w9:t8", targetId: "w9:t8", workspaceId: "w9" })]);
		const s = session(fake, file, { cleanupWorktree: cleanup });
		await s.start();
		expect(cleanup).not.toHaveBeenCalled();
		expect(s.registry.get("pasado")?.status).toBe("closed");
		expect(s.registry.get("sin-worktree")?.status).toBe("closed");
		expect(closed(file).map((e) => e.data)).toEqual([{ agent: "pasado" }, { agent: "sin-worktree" }]);
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: despachos cerrados al arrancar porque su agente ya no está en herdr: sin-worktree." }]);
		s.feed.stop();
	});
});

describe("reconcile: herdr does not answer the snapshot", () => {
	it("one visible notice, nothing thrown, the records stay live and unwatched (nothing written); herdr_close still closes them by hand", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file);
		fake.failOnce("session.snapshot", { code: "internal_error", message: "boom" });
		await expect(s.start()).resolves.toBeUndefined();
		expect(s.notices).toEqual([
			{
				kind: "error",
				content: "herdr-tools: el registro de despachos no se pudo reconciliar con herdr — herdr session.snapshot: internal_error — boom; quedan vivos SIN vigilar: beta — ciérralos con herdr_close, o vuelve a arrancar cuando herdr responda.",
			},
		]);
		expect(s.registry.get("beta")?.status).toBe("live");
		expect(closed(file)).toEqual([]);
		expect(opened(file)).toHaveLength(1);
		// unwatched: working → done below is not a settle (no baseline was taken)
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		await s.settled();
		expect(s.notes).toEqual([]);
		expect(closeCalls(fake)).toEqual([]);
		// by hand it is an ordinary close: the record is this session's and herdr has the tab
		expect(await s.lifecycle.close("beta")).toEqual({ name: "beta", outcome: "closed", topology: "tab", targetId: "w2:t1" });
		expect(closed(file)).toEqual([closeEntry("beta")]);
	});
});

describe("start without herdr", () => {
	it("with live records: the usual notice, plus their names — they stay live, unwatched, and nothing is written", async () => {
		fake = await startFakeHerdr();
		const socketPath = fake.socketPath;
		await fake.close();
		fake = undefined; // herdr is gone
		const file = sessionFile([betaEntry()]);
		const s = session({ socketPath, requests: [] }, file);
		await s.start();
		expect(s.notices).toEqual([
			{
				kind: "unavailable",
				content: `herdr-tools: sin herdr (socket ${socketPath} inaccesible — ENOENT) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_delegate, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error. Despachos de esta sesión que quedan vivos SIN vigilar: beta — ciérralos con herdr_close cuando herdr responda.`,
			},
		]);
		expect(s.registry.get("beta")?.status).toBe("live");
		expect(file.entries).toHaveLength(1);
	});

	it("without live records: the notice is exactly the one of #33/#34", async () => {
		fake = await startFakeHerdr();
		const socketPath = fake.socketPath;
		await fake.close();
		fake = undefined;
		const file = sessionFile([betaEntry({ agent: "pasado", status: "closed" })]);
		const s = session({ socketPath, requests: [] }, file);
		await s.start();
		expect(s.notices).toEqual([{ kind: "unavailable", content: `herdr-tools: sin herdr (socket ${socketPath} inaccesible — ENOENT) — herdr_status, herdr_read, herdr_dispatch, herdr_close, herdr_watch, herdr_unwatch, herdr_open, herdr_layout, herdr_launch, herdr_delegate, herdr_run, herdr_keys, herdr_send y herdr_ask devolverán este error.` }]);
	});
});

describe("legacy sessions (written before the rewrite) are read the same", () => {
	const OLD_BETA = {
		agent: "beta",
		taskId: "hd-7",
		topology: "tab",
		targetId: "w2:t1",
		paneId: "w2:p1",
		cwd: "/home/kx/dev/nyx",
		worktree: { repo: "/repo", dir: "/repo/.hd-worktrees/beta", branch: "hd/beta" },
		keepOpen: false,
		createdAt: 1700000000000,
		status: "live",
		piArgs: ["--no-skills"],
		task: "arregla el ticket 9\n\nmás contexto",
		kind: "pi",
		setupCommand: "pnpm install --frozen-lockfile",
		interruptGrace: false,
	};

	it("dispatch-record / dispatch-close (main) and the pre-rename herdr-dispatch-*: same treatment, field by field", () => {
		const expected = {
			agent: "beta",
			taskId: "hd-7",
			topology: "tab",
			targetId: "w2:t1",
			paneId: "w2:p1",
			tabId: "",
			workspaceId: "",
			cwd: "/home/kx/dev/nyx",
			keepOpen: false,
			createdAt: 1700000000000,
			status: "live",
			kind: "pi",
			title: "arregla el ticket 9",
			worktree: { repo: "/repo", dir: "/repo/.hd-worktrees/beta", branch: "hd/beta" },
			setupCommand: "pnpm install --frozen-lockfile",
		};
		expect(restoreRegistry([otherEntry("dispatch-record", OLD_BETA)])).toEqual({ records: [expected], ignored: [] });
		expect(restoreRegistry([otherEntry("herdr-dispatch-record", OLD_BETA)])).toEqual({ records: [expected], ignored: [] });
		// closes in both legacy shapes
		expect(restoreRegistry([otherEntry("dispatch-record", OLD_BETA), otherEntry("dispatch-close", { agent: "beta" })]).records[0]?.status).toBe("closed");
		expect(restoreRegistry([otherEntry("herdr-dispatch-record", OLD_BETA), otherEntry("herdr-dispatch-close", { agent: "beta" })]).records[0]?.status).toBe("closed");
	});

	it("the replay is the branch in order: a close closes, a later record of the same agent opens it again, a record written closed stays closed", () => {
		const r = restoreRegistry([betaEntry(), closeEntry("beta"), betaEntry({ taskId: "hd-2", title: "otra vez" }), otherEntry("dispatch-record", { ...OLD_BETA, agent: "viejo", status: "closed" })]);
		expect(r.records.map((x) => [x.agent, x.taskId, x.status, x.title])).toEqual([
			["beta", "hd-2", "live", "otra vez"],
			["viejo", "hd-7", "closed", "arregla el ticket 9"],
		]);
		expect(r.ignored).toEqual([]);
	});

	it("anything else in the branch is none of our business; a close for an unknown agent is nothing to do", () => {
		const r = restoreRegistry([{ type: "message", message: { role: "user" } }, { type: "custom", customType: "pi.virtual-model-state", data: { provider: "zai" } }, otherEntry("other-extension", { x: 1 }), closeEntry("nadie"), "garbage", null, 42]);
		expect(r).toEqual({ records: [], ignored: [] });
	});

	it("an entry of ours that holds no record is reported and skipped, never fatal", () => {
		const r = restoreRegistry([
			otherEntry(DISPATCH_RECORD_TYPE, undefined),
			otherEntry(DISPATCH_RECORD_TYPE, "text"),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, paneId: "" }),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, topology: "grid" }),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, keepOpen: "yes" }),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, createdAt: "ayer" }),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, status: "zombie" }),
			otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, worktree: { repo: "/repo", dir: "/repo/.hd-worktrees/beta" } }),
			{ type: "custom", customType: DISPATCH_CLOSE_TYPE, data: {} },
			otherEntry("dispatch-close", { agent: 7 }),
		]);
		expect(r.records).toEqual([{ ...BETA, worktree: undefined, setupCommand: undefined }]);
		expect(r.ignored).toEqual([
			"entrada #0 (herdr-dispatch): sin datos",
			"entrada #1 (herdr-dispatch): sin datos",
			"entrada #2 (herdr-dispatch): falta un campo de texto (agent, taskId, targetId, paneId, cwd)",
			"entrada #3 (herdr-dispatch): topology \"grid\" no vale",
			"entrada #4 (herdr-dispatch): keepOpen no es un booleano",
			"entrada #5 (herdr-dispatch): createdAt no es un número",
			"entrada #6 (herdr-dispatch): status \"zombie\" no vale",
			"entrada #8 (herdr-dispatch-close): cierre sin agente",
			"entrada #9 (dispatch-close): cierre sin agente",
		]);
	});

	it("the start reports the skipped entries in ONE visible notice and goes on with the records that could be read", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "working");
		const file = sessionFile([betaEntry(), otherEntry(DISPATCH_RECORD_TYPE, { agent: "roto" }), otherEntry("dispatch-record", { ...OLD_BETA, agent: "viejo", status: "closed" })]);
		const s = session(fake, file);
		await s.start();
		expect(s.notices).toEqual([
			{ kind: "error", content: "herdr-tools: entradas del registro de despachos ignoradas — entrada #1 (herdr-dispatch): falta un campo de texto (agent, taskId, targetId, paneId, cwd)" },
			{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (working)." },
		]);
		expect(s.registry.get("viejo")).toMatchObject({ status: "closed", taskId: "hd-7", title: "arregla el ticket 9" });
		s.feed.stop();
	});

	it("end to end: a legacy record is watched, settles, auto-closes, and everything written from now on is in the new shape", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile([otherEntry("dispatch-record", OLD_BETA)]);
		const s = session(fake, file);
		await s.start();
		// the legacy record had no tab / workspace: taken from where herdr has the agent now
		expect(s.registry.get("beta")).toMatchObject({ status: "live", taskId: "hd-7", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", title: "arregla el ticket 9" });
		await s.settled();
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		const [n] = await s.until(1);
		await s.drained();
		expect(n).toMatchObject({ kind: "settled", agent: "beta", state: "done", keepOpen: false });
		expect(closeCalls(fake)).toEqual(["tab.close"]);
		expect(closed(file)).toEqual([closeEntry("beta")]);
		expect(opened(file)).toEqual([otherEntry(DISPATCH_RECORD_TYPE, { ...OLD_BETA, piArgs: undefined, task: undefined, interruptGrace: undefined, tabId: "w2:t1", workspaceId: "w2", title: "arregla el ticket 9" })]);
	});

	it("task ids: restored hd-1 and hd-5 → the next dispatch is hd-6", () => {
		const registry = new DispatchRegistry();
		registry.adoptAll(restoreRegistry([betaEntry(), betaEntry({ agent: "otro", taskId: "hd-5" })]).records);
		expect(registry.reserveTaskId()).toBe("hd-6");
	});
});

describe("the agent lives elsewhere now", () => {
	it("relocate: location and what gets closed follow the agent, one entry written again; nothing written when nothing changed; unknown agent → undefined", () => {
		const file = sessionFile();
		const registry = new DispatchRegistry(file.store);
		registry.adopt({ ...BETA, topology: "pane", targetId: "w2:p1" });
		expect(registry.relocate("beta", { paneId: "w2:p2", tabId: "w2:t1", workspaceId: "w2" })).toEqual({ ...BETA, topology: "pane", targetId: "w2:p2", paneId: "w2:p2" });
		expect(registry.relocate("beta", { paneId: "w2:p2", tabId: "w2:t1", workspaceId: "w2" })).toEqual({ ...BETA, topology: "pane", targetId: "w2:p2", paneId: "w2:p2" });
		expect(opened(file)).toEqual([otherEntry(DISPATCH_RECORD_TYPE, { ...BETA, topology: "pane", targetId: "w2:p2", paneId: "w2:p2" })]);
		expect(registry.relocate("nobody", { paneId: "w2:p2", tabId: "w2:t1", workspaceId: "w2" })).toBeUndefined();
		expect(targetFor("tab", { paneId: "p", tabId: "t", workspaceId: "w" })).toBe("t");
		expect(targetFor("pane", { paneId: "p", tabId: "t", workspaceId: "w" })).toBe("p");
		expect(targetFor("workspace", { paneId: "p", tabId: "t", workspaceId: "w" })).toBe("w");
	});

	it("end to end: the record says a pane that no longer exists; the agent is watched where it IS and that is what gets closed", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "working");
		const file = sessionFile([betaEntry({ topology: "pane", paneId: "w2:p9", targetId: "w2:p9" })]);
		const s = session(fake, file);
		await s.start();
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (working)." }]);
		expect(s.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		await s.settled();
		expect(fake.subscriptions.flat().map((x) => x.pane_id).filter((id) => id !== undefined)).toEqual(["w2:p1"]); // the global kinds carry no pane
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		await s.until(1);
		await s.drained();
		expect(s.registry.get("beta")).toMatchObject({ status: "closed", paneId: "w2:p1", targetId: "w2:p1" });
		expect(fake.requests.filter((r) => r.method === "pane.close").map((r) => r.params)).toEqual([{ pane_id: "w2:p1" }]);
		expect(closed(file)).toEqual([closeEntry("beta")]);
	});
});

describe("how the agent is when the session comes back (ruling D1)", () => {
	it("done: it finished while pi was not running → settled AT ONCE like any settle (output, notification, tab closed, record closed, close entry)", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "done");
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file);
		const before = fake.requests.length;
		await s.start();
		expect(s.notes).toEqual([{ kind: "settled", agent: "beta", state: "done", keepOpen: false, content: "[beta] settled (done)\n\nlisto\nsin warnings" }]);
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: asentados al volver (ya habían terminado): beta (done)." }]);
		// the settle is verified like any other that closes something: agent.get before the close
		expect(fake.requests.slice(before).map((r) => r.method)).toEqual(["ping", "session.snapshot", "agent.get", "agent.read", "tab.close", "events.subscribe"]);
		expect(fake.requests.find((r) => r.method === "tab.close")?.params).toEqual({ tab_id: "w2:t1" });
		expect(s.registry.get("beta")?.status).toBe("closed");
		expect(closed(file)).toEqual([closeEntry("beta")]);
		await s.settled();
		expect(s.notes).toHaveLength(1); // and never again
	});

	it("done + keepOpen: settled at once with the keepOpen note, nothing closed, still watched on `done` — done → idle is NOT a second settle; the next round is", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "done");
		const file = sessionFile([betaEntry({ keepOpen: true })]);
		const s = session(fake, file);
		await s.start();
		expect(s.notes.map((n) => n.kind)).toEqual(["settled"]);
		expect(s.notes[0]?.content).toBe("[beta] settled (done)\n\nlisto\nsin warnings\n\n(keepOpen: el pane queda abierto — para otra ronda usa herdr_send y recibirás otro settled; ciérralo con herdr_close)");
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: asentados al volver (ya habían terminado): beta (done). vigilancia re-armada para: beta (done)." }]);
		expect(closeCalls(fake)).toEqual([]);
		expect(s.registry.get("beta")?.status).toBe("live");
		expect(s.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		await s.settled();
		fake.setStatus("w2:p1", "idle"); // viewed later
		await s.settled();
		expect(s.notes).toHaveLength(1);
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		await s.until(2);
		await s.drained();
		expect(s.notes.map((n) => n.kind)).toEqual(["settled", "settled"]);
		expect(closeCalls(fake)).toEqual([]);
	});

	it("idle: re-armed and waits — nothing to settle, nothing new to read; the summary says so; the next round settles", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile([betaEntry()]); // beta is idle in the sample snapshot
		const s = session(fake, file);
		await s.start();
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (idle). beta está idle: no recibirás otro settled de él hasta que vuelva a trabajar." }]);
		await s.settled();
		expect(s.notes).toEqual([]);
		expect(closeCalls(fake)).toEqual([]);
		expect(s.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		const [n] = await s.until(1);
		await s.drained();
		expect(n).toMatchObject({ kind: "settled", agent: "beta", state: "done" });
		expect(closeCalls(fake)).toEqual(["tab.close"]);
	});

	it("blocked: the blocked notice of the normal flow (turn-triggering), taken as the baseline; the round settles later", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "blocked");
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file);
		await s.start();
		expect(s.notes).toEqual([{ kind: "blocked", agent: "beta", content: "[beta] blocked — el agente espera aprobación o input de un humano. Decídelo en su pane (visible en herdr); no se cerrará solo." }]);
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (blocked)." }]);
		await s.settled();
		fake.setStatus("w2:p1", "working");
		await s.settled();
		fake.setStatus("w2:p1", "done");
		await s.until(2);
		await s.drained();
		expect(s.notes[1]).toMatchObject({ kind: "settled", agent: "beta", state: "done" });
		expect(closeCalls(fake)).toEqual(["tab.close"]);
	});

	it("done in the snapshot but working when verified (a blip, or a human typed in its pane) → nothing settles, it is re-armed on working and settles once later", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "done");
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file);
		fake.on("agent.get", () => ({ result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "working", name: "beta" } } }));
		await s.start();
		expect(s.notes).toEqual([]);
		expect(closeCalls(fake)).toEqual([]);
		expect(closed(file)).toEqual([]);
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (working)." }]);
		expect(s.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		await s.settled();
		fake.on("agent.get", (req) => ({ result: { type: "agent_info", agent: { pane_id: "w2:p1", agent_status: "done", name: "beta" } } }));
		fake.setStatus("w2:p1", "done");
		await s.until(1);
		await s.drained();
		expect(s.notes.map((n) => n.kind)).toEqual(["settled"]);
		expect(closeCalls(fake)).toEqual(["tab.close"]);
	});

	it("done, but herdr cannot verify it (agent.get unreachable mid-reconcile) → no false settle: re-armed on working, the feed settles it once herdr answers again", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "done");
		let down = true; // herdr went away between the snapshot and the verification
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down && method === "agent.get" ? Promise.reject(new HerdrUnavailableError("socket inaccesible — ENOENT")) : real.request(method, params)) };
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file, { transport });
		await s.start();
		expect(s.notes).toEqual([]);
		expect(closeCalls(fake)).toEqual([]);
		expect(closed(file)).toEqual([]);
		expect(s.registry.get("beta")?.status).toBe("live");
		expect(s.notices).toEqual([{ kind: "info", content: "herdr-tools: vigilancia re-armada para: beta (working)." }]);
		expect(s.lifecycle.watchedPaneIds()).toEqual(["w2:p1"]);
		// still unreachable: this refresh leaves everything for the next one
		await s.settled();
		fake.setStatus("w2:p1", "done");
		await s.settled();
		expect(s.notes).toEqual([]);
		// herdr is back: the same signal now goes through — one settle, one close, one entry
		down = false;
		fake.setStatus("w2:p1", "done");
		await s.until(1);
		await s.drained();
		expect(s.notes.map((n) => n.kind)).toEqual(["settled"]);
		expect(closeCalls(fake)).toEqual(["tab.close"]);
		expect(closed(file)).toEqual([closeEntry("beta")]);
		expect(s.registry.get("beta")?.status).toBe("closed");
	});

	it("a done one whose close fails stays live and the notification says so (the settle's own rule)", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w2:p1", "done");
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		const file = sessionFile([betaEntry()]);
		const s = session(fake, file);
		await s.start();
		expect(s.notes[0]?.content).toMatch(/\n\n⚠ close de tab w2:t1 falló: herdr tab\.close: internal_error — boom — el despacho sigue vivo: ciérralo con herdr_close$/);
		expect(s.registry.get("beta")?.status).toBe("live");
		expect(closed(file)).toEqual([]);
	});

	it("several at once: one summary — closed, settled, re-armed, and the idle hint for the idle one only", async () => {
		fake = await startFakeHerdr();
		const snapshot = sampleSnapshot();
		snapshot.agents = snapshot.agents.map((a) => (a.pane_id === "w2:p2" ? { ...a, name: "largo", agent_status: "idle" } : a.pane_id === "w2:p1" ? { ...a, name: "corto" } : a));
		snapshot.panes = snapshot.panes.map((p) => (p.pane_id === "w2:p2" ? { ...p, agent_status: "idle" } : p));
		fake.setSnapshot(snapshot);
		fake.setStatus("w2:p1", "done");
		const file = sessionFile([
			betaEntry({ agent: "corto", keepOpen: true }),
			betaEntry({ agent: "fantasma", paneId: "w9:p9", tabId: "w9:t9", targetId: "w9:t9", workspaceId: "w9", taskId: "hd-2" }),
			betaEntry({ agent: "largo", paneId: "w2:p2", tabId: "w2:t1", targetId: "w2:t1", taskId: "hd-3" }),
		]);
		const s = session(fake, file);
		await s.start();
		expect(s.notes.map((n) => (n.kind === "settled" && "agent" in n ? [n.kind, n.agent] : n.kind))).toEqual([["settled", "corto"]]);
		expect(closeCalls(fake)).toEqual([]);
		expect(s.notices).toEqual([
			{
				kind: "info",
				content:
					"herdr-tools: despachos cerrados al arrancar porque su agente ya no está en herdr: fantasma. asentados al volver (ya habían terminado): corto (done). vigilancia re-armada para: corto (done), largo (idle). largo está idle: no recibirás otro settled de él hasta que vuelva a trabajar.",
			},
		]);
		s.feed.stop();
	});
});

describe("session_shutdown", () => {
	it("closeAll writes ONE close entry per dispatch, none for a close that failed (that dispatch stays live for the resume), none on a second run", async () => {
		fake = await startFakeHerdr();
		const file = sessionFile();
		const s = session(fake, file);
		await s.start();
		const a = await s.run({ task: "keep uno", keepOpen: true });
		const b = await s.run({ task: "otro dos", keepOpen: true });
		await s.settled();
		fake.failOnce("tab.close", { code: "internal_error", message: "boom" });
		expect((await s.lifecycle.closeAll()).map((o) => [o.name, o.outcome])).toEqual([
			[a.agent, "close-failed"],
			[b.agent, "closed"],
		]);
		expect(closed(file)).toEqual([closeEntry(b.agent)]);
		// a resumed session would find exactly that one live
		expect(restoreRegistry(file.entries).records.map((r) => [r.agent, r.status])).toEqual([
			[a.agent, "live"],
			[b.agent, "closed"],
		]);
		expect((await s.lifecycle.closeAll()).map((o) => [o.name, o.outcome])).toEqual([[a.agent, "closed"]]);
		expect(closed(file).map((e) => e.data)).toEqual([{ agent: b.agent }, { agent: a.agent }]);
		expect(await s.lifecycle.closeAll()).toEqual([]);
		expect(closed(file)).toHaveLength(2);
	});
});
