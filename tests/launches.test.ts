/**
 * NUT-169: the launch registry and the watcher survive a `/reload`. The live records of one session are written
 * to a file under the cache root (a dependency here: a temp dir, never the real `~`), re-adopted at load — the
 * agent found by name stays live, else the record is `gone` (kept for herdr_close); pending → unlocated — and the
 * watcher is re-armed on the remainder of the original clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrMethodError } from "../src/errors.ts";
import type { Git } from "../src/intents/worktree.ts";
import type { AgentInfo, AgentStatus, PaneReadResult, SessionSnapshot } from "../src/herdr-types.ts";
import { LaunchRegistry, type LaunchRecord } from "../src/session/launches.ts";
import { defaultCacheRoot, fileLaunchStore, launchFileFor } from "../src/session/launch-store.ts";
import { readopt } from "../src/session/readopt.ts";
import { WATCH_POLL_MS, createWatcher, type Watcher } from "../src/watcher/watcher.ts";

let cache: string;
/** Every watcher a reload armed: stopped with the test, so no timer outlives it. */
const watchers: Watcher[] = [];
beforeEach(() => {
	vi.useFakeTimers();
	cache = mkdtempSync(join(tmpdir(), "herdr-launches-"));
});
afterEach(() => {
	for (const w of watchers.splice(0)) w.stop();
	vi.useRealTimers();
	rmSync(cache, { recursive: true, force: true });
});

const PANE = "w1:p1";
const FILE = join("herdr-tools", "launches", "w1:p1.json");
const file = (pane = PANE): string => join(cache, "herdr-tools", "launches", `${pane}.json`);
const store = (pane = PANE) => fileLaunchStore(launchFileFor(cache, pane)!);
const written = (pane = PANE): { version: number; records: LaunchRecord[] } => JSON.parse(readFileSync(file(pane), "utf8"));
/** Everything under the cache root, sorted: what «nothing written» is asserted against. */
const tree = (): string[] => (existsSync(cache) ? readdirSync(cache, { recursive: true }).map(String).sort() : []);

/** A located, prompted launch of `worker`, a workspace of its own, stamped at `promptedAt`. */
function launch(launches: LaunchRegistry, opts: { promptedAt?: number; timeoutMs?: number; name?: string } = {}): LaunchRecord {
	const rec = launches.add({ name: opts.name ?? "worker", topology: "workspace", cwd: "/tmp", createdAt: opts.promptedAt ?? 1, prompted: true, ...(opts.promptedAt !== undefined ? { promptedAt: opts.promptedAt } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
	launches.markCreated(rec, { paneId: "w9:p1", tabId: "w9:t1", workspaceId: "w9" });
	return rec;
}

// NUT-187: a record knows the file its prompt text was written to — in the launch file, so the instance that closes it after a /reload finds it too — and the file goes with markClosed.
describe("the prompt file of a record (NUT-187)", () => {
	it("survives the store's round trip and is removed by markClosed; a record without one closes as before", () => {
		const base = mkdtempSync(join(tmpdir(), "herdr-promptfile-"));
		const file = join(base, "w1:p2.txt");
		writeFileSync(file, "prompt");
		const launchFile = join(base, "launches.json");
		new LaunchRegistry(fileLaunchStore(launchFile)).add({ name: "p", topology: "tab", cwd: "/tmp", createdAt: 0, promptFile: file });
		const reloaded = new LaunchRegistry(fileLaunchStore(launchFile));
		expect(reloaded.live().find((r) => r.name === "p")?.promptFile).toBe(file);
		reloaded.markClosed(reloaded.live()[0]);
		expect(existsSync(file)).toBe(false);
		const bare = new LaunchRegistry();
		expect(() => bare.markClosed(bare.add({ name: "q", topology: "tab", cwd: "/tmp", createdAt: 0 }))).not.toThrow();
		rmSync(base, { recursive: true, force: true });
	});
});

describe("the launch store (NUT-169): the file", () => {
	it("is <cacheRoot>/herdr-tools/launches/<pane>.json; without a pane id, or without a cache root, there is none", () => {
		expect(launchFileFor("/cache", "w1:p1")).toBe(join("/cache", "herdr-tools", "launches", "w1:p1.json"));
		expect(launchFileFor("/cache", undefined)).toBeUndefined();
		expect(launchFileFor("/cache", "  ")).toBeUndefined();
		expect(launchFileFor(undefined, "w1:p1")).toBeUndefined();
	});

	it("the cache root is XDG_CACHE_HOME, else HOME/.cache, else nothing", () => {
		expect(defaultCacheRoot({ XDG_CACHE_HOME: "/xdg", HOME: "/home/u" })).toBe("/xdg");
		expect(defaultCacheRoot({ XDG_CACHE_HOME: " ", HOME: "/home/u" })).toBe(join("/home/u", ".cache"));
		expect(defaultCacheRoot({ HOME: "/home/u" })).toBe(join("/home/u", ".cache"));
		expect(defaultCacheRoot({})).toBeUndefined();
	});

	it("writes the live records atomically on every change — create, located, prompted, closed — the directory on demand, nothing left behind", () => {
		expect(tree()).toEqual([]);
		const launches = new LaunchRegistry(store());
		const rec = launches.add({ name: "worker", topology: "workspace", cwd: "/tmp", createdAt: 7 });
		expect(written().records).toEqual([expect.objectContaining({ name: "worker", createdAt: 7, status: "live", targetId: "" })]);
		expect(written().version).toBe(1);
		launches.markCreated(rec, { paneId: "w9:p1", tabId: "w9:t1", workspaceId: "w9" });
		expect(written().records[0]).toMatchObject({ targetId: "w9", paneId: "w9:p1", tabId: "w9:t1", workspaceId: "w9" });
		launches.markPrompted(rec, 1234);
		expect(written().records[0]).toMatchObject({ prompted: true, promptedAt: 1234 });
		expect(written().records[0]).not.toHaveProperty("timeoutMs");
		launches.markRepoWorkspace(rec, "w8");
		expect(written().records[0]).toMatchObject({ repoWorkspaceId: "w8" });
		// Only the live records: the closed one leaves the file at once.
		const other = launches.add({ name: "other", topology: "tab", cwd: "/tmp", createdAt: 8 });
		launches.markUnlocated(other, "malformed");
		expect(written().records.map((r) => r.name)).toEqual(["worker", "other"]);
		launches.markClosed(other);
		expect(written().records.map((r) => r.name)).toEqual(["worker"]);
		// No temporary file survives a write, and the directory appeared on demand.
		expect(tree()).toEqual(["herdr-tools", "herdr-tools/launches", FILE]);
	});

	it("a registry without a store (no pane id) writes nothing, anywhere", () => {
		const launches = new LaunchRegistry();
		const rec = launch(launches);
		launches.markClosed(rec);
		expect(tree()).toEqual([]);
	});

	it("two panes, two files: a record never crosses from one to the other", () => {
		const mine = new LaunchRegistry(store("w1:p1"));
		const yours = new LaunchRegistry(store("w2:p3"));
		launch(mine, { name: "alpha" });
		launch(yours, { name: "beta" });
		expect(written("w1:p1").records.map((r) => r.name)).toEqual(["alpha"]);
		expect(written("w2:p3").records.map((r) => r.name)).toEqual(["beta"]);
	});

	it("the file disappears after the last close, and only then", () => {
		const launches = new LaunchRegistry(store());
		const a = launch(launches, { name: "alpha" });
		const b = launch(launches, { name: "beta" });
		launches.markClosed(a);
		expect(existsSync(file())).toBe(true);
		launches.markClosed(b);
		expect(existsSync(file())).toBe(false);
		// And comes back with the next record.
		launch(launches, { name: "gamma" });
		expect(written().records.map((r) => r.name)).toEqual(["gamma"]);
	});

	it("a load of a missing, unreadable, foreign or half-shaped file is no records or fewer — never a throw", () => {
		expect(store().load()).toEqual([]);
		mkdirSync(join(cache, "herdr-tools", "launches"), { recursive: true });
		writeFileSync(file(), "{ not json");
		expect(store().load()).toEqual([]);
		writeFileSync(file(), JSON.stringify({ version: 2, records: [{ name: "x", topology: "tab" }] }));
		expect(store().load()).toEqual([]);
		writeFileSync(file(), JSON.stringify({ records: "nope" }));
		expect(store().load()).toEqual([]);
		writeFileSync(
			file(),
			JSON.stringify({
				version: 1,
				records: [
					{ name: "kept", topology: "workspace", targetId: "w9", paneId: "w9:p1", tabId: "w9:t1", workspaceId: "w9", cwd: "/tmp", createdAt: 5, status: "live", prompted: true, promptedAt: 50, timeoutMs: 5, close: true, branch: "kept" },
					{ name: "ended", topology: "tab", cwd: "/tmp", status: "closed" },
					{ name: 7, topology: "workspace" },
					{ name: "no-topology" },
					{ name: "lost", topology: "tab", cwd: "/tmp", status: "gone" },
					{ name: "mid-close", topology: "tab", cwd: "/tmp", status: "closing" },
					"junk",
					{ name: "bare", topology: "tab", cwd: "/tmp" },
				],
			}),
		);
		expect(new LaunchRegistry(store()).live()).toEqual([
			expect.objectContaining({ name: "kept", status: "live", prompted: true, promptedAt: 50, timeoutMs: 5, close: true, branch: "kept", createdAt: 5 }),
			expect.objectContaining({ name: "lost", topology: "tab", status: "gone" }),
			// NUT-204: `closing` is a session status, never launchable — a /reload mid-close finds the record live again, for herdr_close to finish it.
			expect.objectContaining({ name: "mid-close", topology: "tab", status: "live" }),
			expect.objectContaining({ name: "bare", topology: "tab", status: "live", targetId: "", paneId: "", tabId: "", workspaceId: "", createdAt: 0 }),
		]);
	});

	it("a write that cannot happen (a FILE where the directory should be: ENOTDIR for every user, root included) is swallowed: the registry still works", () => {
		// Not an unwritable path: as root (CI) `/nonexistent-root/…` is created with pleasure, and the test would write under /.
		writeFileSync(join(cache, "herdr-tools"), "a file, not a directory");
		const blocked = fileLaunchStore(launchFileFor(cache, PANE)!);
		const launches = new LaunchRegistry(blocked);
		const rec = launch(launches);
		expect(() => launches.markClosed(rec)).not.toThrow();
		expect(launches.live()).toEqual([]);
		expect(readFileSync(join(cache, "herdr-tools"), "utf8")).toBe("a file, not a directory");
		expect(tree()).toEqual(["herdr-tools"]);
	});

	it("after detach() nothing more is written: a close the dying instance still runs does not rewrite the file (NUT-169)", () => {
		const launches = new LaunchRegistry(store());
		const rec = launch(launches, { name: "worker", promptedAt: 100 });
		launches.detach();
		// The watcher's close in flight, after session_shutdown.
		launches.markClosed(rec);
		launch(launches, { name: "late", promptedAt: 200 });
		expect(written().records.map((r) => r.name)).toEqual(["worker"]);
		expect(existsSync(file())).toBe(true);
		// The registry itself goes on in memory.
		expect(launches.live().map((r) => r.name)).toEqual(["late"]);
	});

	it("markGone never reopens a closed record: a close racing a poll's agent.get leaves it closed, and the file as the close wrote it", () => {
		const launches = new LaunchRegistry(store());
		const rec = launch(launches, { name: "worker", promptedAt: 100 });
		launches.markClosed(rec);
		expect(existsSync(file())).toBe(false);
		launches.markGone(rec);
		expect(launches.find("worker")).toBeUndefined();
		expect(launches.live()).toEqual([]);
		expect(existsSync(file())).toBe(false);
		// A live one still takes the mark.
		const other = launch(launches, { name: "other", promptedAt: 100 });
		launches.markGone(other);
		expect(written().records.map((r) => [r.name, r.status])).toEqual([["other", "gone"]]);
	});

	it("NUT-64: markMoved writes the new location through — a plain launch closes by the pane it is in now, a worktree launch keeps its worktree's workspace — and the previous pane id survives the reload", () => {
		const launches = new LaunchRegistry(store());
		const rec = launch(launches, { name: "worker", promptedAt: 100 });
		launches.markMoved(rec, { paneId: "w5Q:p6W", tabId: "w5Q:t6W", workspaceId: "w5Q" });
		expect(rec).toMatchObject({ status: "live", paneId: "w5Q:p6W", tabId: "w5Q:t6W", workspaceId: "w5Q", topology: "pane", targetId: "w5Q:p6W", previousPaneId: "w9:p1" });
		expect(written().records[0]).toMatchObject({ name: "worker", paneId: "w5Q:p6W", tabId: "w5Q:t6W", workspaceId: "w5Q", topology: "pane", targetId: "w5Q:p6W", previousPaneId: "w9:p1", promptedAt: 100 });
		const reloaded = new LaunchRegistry(store());
		expect(reloaded.find("worker")).toMatchObject({ paneId: "w5Q:p6W", previousPaneId: "w9:p1", topology: "pane", targetId: "w5Q:p6W" });
		// A worktree launch: the pane follows, what it closes does not (D7 needs the worktree's workspace).
		const wt = launches.add({ name: "builder", topology: "workspace", cwd: "/wt/builder", createdAt: 1, branch: "builder", base: "main", mainCheckout: "/repo" });
		launches.markCreated(wt, { paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3" });
		launches.markMoved(wt, { paneId: "w5Q:p7W", tabId: "w5Q:t7W", workspaceId: "w5Q" });
		expect(wt).toMatchObject({ paneId: "w5Q:p7W", tabId: "w3:t1", workspaceId: "w3", topology: "workspace", targetId: "w3", previousPaneId: "w3:p1" });
	});
});

/** The herdr the re-adoption asks: who lives (by name), and what `agent.get` answers for `worker`. */
function herdr(living: string[], status: AgentStatus = "working") {
	const h = {
		living,
		status,
		refuses: false,
		snapshot: vi.fn(async (): Promise<SessionSnapshot> => {
			if (h.refuses) throw new Error("socket closed");
			return { agents: h.living.map((name) => ({ name })) } as unknown as SessionSnapshot;
		}),
		getAgent: vi.fn(async (): Promise<AgentInfo> => {
			if (!h.living.includes("worker")) throw new HerdrMethodError("agent.get", "agent_not_found", "agent worker not found");
			return { terminal_id: "t1", workspace_id: "w9", tab_id: "w9:t1", pane_id: "w9:p1", focused: false, agent_status: h.status, revision: 1, agent: "pi", name: "worker", cwd: "/tmp", interactive_ready: true, state_change_seq: 1 };
		}),
		readAgent: vi.fn(async (): Promise<PaneReadResult> => ({ pane_id: "w9:p1", workspace_id: "w9", tab_id: "w9:t1", source: "recent_unwrapped", format: "text", text: " OK\n", revision: 1, truncated: false })),
		readPane: vi.fn(async () => h.readAgent()),
		closeTab: vi.fn(async () => {}),
		closePane: vi.fn(async () => {}),
		closeWorkspace: vi.fn(async () => {}),
		removeWorktree: vi.fn(async () => ({ workspaceId: "w9", path: "/nowhere", forced: false })),
	};
	return h;
}

/** No worktree in these tests: git answers nothing, and no close ever asks it. */
const NO_GIT: Git = { run: async () => ({ code: 1, stdout: "", stderr: "" }) };

/** The `/reload`: a new registry over the same file, the re-adoption, and the watcher re-armed on what survived. */
async function reload(h: ReturnType<typeof herdr>): Promise<{ launches: LaunchRegistry; notices: string[] }> {
	const launches = new LaunchRegistry(store());
	await readopt(launches, { snapshot: h.snapshot });
	const notices: string[] = [];
	const watcher = createWatcher({ client: h, launches, deliver: (text) => notices.push(text), git: NO_GIT });
	if (launches.live().some((rec) => rec.prompted && rec.status === "live")) {
		watcher.start();
		watchers.push(watcher);
	}
	return { launches, notices };
}

const tick = () => vi.advanceTimersByTimeAsync(WATCH_POLL_MS);

describe("re-adopt on load (NUT-169)", () => {
	it("a record whose agent still lives is adopted whole — herdr_close closes it by name without force", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { name: "worker", promptedAt: 100, timeoutMs: 60_000 });
		const h = herdr(["worker"]);
		const { launches } = await reload(h);
		expect(launches.find("worker")).toMatchObject({ name: "worker", prompted: true, promptedAt: 100, timeoutMs: 60_000, targetId: "w9", status: "live" });
		expect(h.snapshot).toHaveBeenCalledTimes(1);
		// What herdr_close sees: the record is this session's.
		expect(launches.pending("worker")).toBe(false);
		expect(written().records.map((r) => r.name)).toEqual(["worker"]);
	});

	it("a record found closing at load (a /reload mid-close) is live again and named in the load's report: herdr_close finishes it; one whose agent is gone is marked gone like any other (NUT-204)", async () => {
		const before = new LaunchRegistry(store());
		const rec = launch(before, { name: "worker", promptedAt: 100 });
		before.markClosing(rec);
		expect(written().records.map((r) => [r.name, r.status])).toEqual([["worker", "closing"]]);
		launch(before, { name: "alpha", promptedAt: 100 });
		const h = herdr(["worker"]);
		const launches = new LaunchRegistry(store());
		expect(launches.find("worker")).toMatchObject({ name: "worker", status: "live", targetId: "w9" });
		expect(await readopt(launches, { snapshot: h.snapshot })).toBe(
			"herdr-tools: worker was being closed when the session reloaded — it is live again; herdr_close worker finishes it",
		);
		expect(launches.find("alpha")).toMatchObject({ name: "alpha", status: "gone" });
		// Nothing to report without such a record.
		const again = new LaunchRegistry(store());
		expect(await readopt(again, { snapshot: h.snapshot })).toBe("");
	});

	it("a located record whose agent is gone keeps the in-session GONE shape: status gone, never polled, still closable by name, and still in the file", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { name: "worker", promptedAt: 100 });
		launch(before, { name: "alpha", promptedAt: 100 });
		// The stub answers `worker` only: alpha is the one herdr no longer lists.
		const h = herdr(["worker"]);
		const { launches, notices } = await reload(h);
		expect(launches.live().map((r) => [r.name, r.status])).toEqual([
			["worker", "live"],
			["alpha", "gone"],
		]);
		// Still this session's: herdr_close resolves it by name, without force, with everything its close needs.
		expect(launches.find("alpha")).toMatchObject({ name: "alpha", status: "gone", targetId: "w9", workspaceId: "w9", prompted: true, promptedAt: 100 });
		// Never polled: the watcher follows the live one only.
		await tick();
		expect(h.getAgent).toHaveBeenCalledTimes(1);
		expect(h.getAgent).toHaveBeenCalledWith("worker");
		expect(notices).toEqual([]);
		// Written as gone: the next instance knows both without asking.
		expect(written().records.map((r) => [r.name, r.status])).toEqual([
			["worker", "live"],
			["alpha", "gone"],
		]);
		// And a reloaded gone record stays gone — not judged again, not polled, not told.
		const again = await reload(herdr(["worker", "alpha"]));
		expect(again.launches.live().map((r) => [r.name, r.status])).toEqual([
			["worker", "live"],
			["alpha", "gone"],
		]);
		await tick();
		expect(again.notices).toEqual([]);
	});

	it("nothing located is dropped at load: the file keeps every record until herdr_close ends it", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { name: "lonely", promptedAt: 100 });
		const { launches } = await reload(herdr([]));
		expect(existsSync(file())).toBe(true);
		expect(launches.find("lonely")).toMatchObject({ status: "gone" });
		launches.markClosed(launches.find("lonely")!);
		expect(existsSync(file())).toBe(false);
	});

	it("a record whose creation never answered (no location, no note) is kept, unlocated — what that creation made may exist: herdr_close resolves it by its label, D7 included from its branch", async () => {
		const before = new LaunchRegistry(store());
		// The record as `add` wrote it: the worktree's fields are there from the start, only the creation's answer is missing.
		before.add({ name: "pending", topology: "workspace", cwd: "/wt/pending", createdAt: 1, branch: "pending", base: "main", mainCheckout: "/repo" });
		launch(before, { name: "worker", promptedAt: 100 });
		// No agent of that name — it was never started — and still kept: an unlocated record is not judged by its agent.
		const h = herdr(["worker"]);
		const { launches, notices } = await reload(h);
		expect(launches.live().map((r) => r.name)).toEqual(["pending", "worker"]);
		expect(launches.unlocated("pending")).toMatchObject({ name: "pending", note: "the instance died before its creation answered", targetId: "", branch: "pending", base: "main", mainCheckout: "/repo" });
		expect(launches.pending("pending")).toBe(false);
		expect(launches.find("pending")).toBeUndefined(); // nothing is closed by id: the label is herdr_close's to look up
		// Never polled: it was never prompted.
		await tick();
		expect(h.getAgent).toHaveBeenCalledTimes(1);
		expect(h.getAgent).toHaveBeenCalledWith("worker");
		expect(notices).toEqual([]);
		expect(written().records.map((r) => r.name)).toEqual(["pending", "worker"]);
		// An unlocated one (#69) with no agent either stays too — on its own, from a clean file.
		rmSync(file());
		const before2 = new LaunchRegistry(store());
		const unlocated = before2.add({ name: "unlocated", topology: "workspace", cwd: "/tmp", createdAt: 1 });
		before2.markUnlocated(unlocated, "malformed");
		await reload(herdr([]));
		expect(written().records.map((r) => r.name)).toEqual(["unlocated"]);
	});

	it("a refused snapshot decides nothing: every record stays, as it was written", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { name: "worker", promptedAt: 100 });
		const h = herdr([]);
		h.refuses = true;
		const { launches } = await reload(h);
		expect(launches.live().map((r) => r.name)).toEqual(["worker"]);
		expect(written().records.map((r) => r.name)).toEqual(["worker"]);
	});

	it("nothing is asked and nothing armed without a file", async () => {
		const h = herdr(["worker"]);
		const { launches, notices } = await reload(h);
		expect(h.snapshot).not.toHaveBeenCalled();
		expect(launches.live()).toEqual([]);
		await tick();
		expect(h.getAgent).not.toHaveBeenCalled();
		expect(notices).toEqual([]);
	});
});

describe("the watcher re-armed after a /reload (NUT-169)", () => {
	const T0 = 1_700_000_000_000;
	beforeEach(() => {
		vi.setSystemTime(T0);
	});

	it("the settle is still told: the reloaded watcher finds the agent working and delivers SETTLED when it settles", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { promptedAt: Date.now(), timeoutMs: 60_000 });
		const h = herdr(["worker"]);
		// The reload happens 40 s in: the agent still works.
		vi.setSystemTime(T0 + 40_000);
		const { notices } = await reload(h);
		await tick();
		expect(notices).toEqual([]);
		h.status = "idle";
		await tick();
		expect(notices[0]?.split("\n")).toEqual(["SETTLED idle worker w9:p1", "OK"]);
	});

	it("the timeout is still told, on the remainder — not the original: TIMEOUT lands at promptedAt + timeoutMs", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { promptedAt: Date.now(), timeoutMs: 60_000 });
		const h = herdr(["worker"]);
		vi.setSystemTime(T0 + 40_000);
		const { notices } = await reload(h);
		// 58 s after the prompt: still inside the clock (the original, re-armed, would run to 100 s).
		await vi.advanceTimersByTimeAsync(16_000);
		expect(notices).toEqual([]);
		// The deadline passes at 60 s: the next poll says so, once.
		await vi.advanceTimersByTimeAsync(6_000);
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w9:p1"]);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(notices).toHaveLength(1);
	});

	it("a deadline already passed at the reload: no clock runs, and TIMEOUT is reported once at the first poll", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { promptedAt: Date.now(), timeoutMs: 30_000 });
		const h = herdr(["worker"]);
		// The reload happens 5 min later: the clock ran out while nobody watched.
		vi.setSystemTime(T0 + 300_000);
		const { notices } = await reload(h);
		expect(notices).toEqual([]);
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w9:p1"]);
		await tick();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(notices).toHaveLength(1);
	});

	it("an agent gone at the reload is not watched: no GONE for it, nothing polled — the record is gone, not told", async () => {
		const before = new LaunchRegistry(store());
		launch(before, { promptedAt: Date.now() });
		const h = herdr([]);
		const { launches, notices } = await reload(h);
		expect(launches.find("worker")).toMatchObject({ status: "gone" });
		await tick();
		await tick();
		expect(h.getAgent).not.toHaveBeenCalled();
		expect(notices).toEqual([]);
	});
});
