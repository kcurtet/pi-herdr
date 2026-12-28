import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HerdrMethodError } from "../src/errors.ts";
import type { AgentInfo, AgentStatus, PaneReadResult } from "../src/herdr-types.ts";
import { LaunchRegistry, type LaunchRecord } from "../src/session/launches.ts";
import { advance, type Watched } from "../src/watcher/transitions.ts";
import { rawWindowFor } from "../src/readclean.ts";
import { WATCH_POLL_MS, WATCHER_LINES, createWatcher, type WatcherClient } from "../src/watcher/watcher.ts";

const PANE = "w2:p1";
const info = (status: AgentStatus): AgentInfo => ({
	terminal_id: "t1",
	workspace_id: "w2",
	tab_id: "w2:t1",
	pane_id: PANE,
	focused: false,
	agent_status: status,
	revision: 1,
	agent: "pi",
	name: "worker",
	cwd: "/tmp",
	interactive_ready: true,
	state_change_seq: 1,
});
const read = (text: string): PaneReadResult => ({ pane_id: PANE, workspace_id: "w2", tab_id: "w2:t1", source: "recent_unwrapped", format: "text", text, revision: 1, truncated: false });

type StubClient = WatcherClient & { getAgent: ReturnType<typeof vi.fn>; readAgent: ReturnType<typeof vi.fn>; readPane: ReturnType<typeof vi.fn>; closeWorkspace: ReturnType<typeof vi.fn> };

/** An in-memory herdr for one agent: what the next `agent.get` answers and what every read returns; `error`, once set, is thrown by every `agent.get`. */
class Stub {
	status: AgentStatus;
	output: string;
	error: Error | undefined;
	readonly client: StubClient;

	constructor(status: AgentStatus, output: string) {
		this.status = status;
		this.output = output;
		this.error = undefined;
		this.client = {
			getAgent: vi.fn(async () => {
				if (this.error) throw this.error;
				return info(this.status);
			}),
			readAgent: vi.fn(async () => read(this.output)),
			readPane: vi.fn(async () => read(this.output)),
			closeTab: vi.fn(async () => {}),
			closePane: vi.fn(async () => {}),
			closeWorkspace: vi.fn(async () => {}),
		};
	}
}

const stub = (status: AgentStatus, output = " OK\n"): Stub => new Stub(status, output);

interface WatchOptions {
	prompted?: boolean;
	timeoutMs?: number;
	close?: boolean;
}

/** A launched agent this session owns: `worker`, a workspace of its own. */
function record(launches: LaunchRegistry, opts: WatchOptions = {}): LaunchRecord {
	const rec = launches.add({ name: "worker", topology: "workspace", cwd: "/tmp", createdAt: 1, watch: true, ...opts });
	launches.markCreated(rec, { paneId: PANE, tabId: "w2:t1", workspaceId: "w2" });
	return rec;
}

const gone = (): HerdrMethodError => new HerdrMethodError("agent.get", "agent_not_found", "agent worker not found");

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

const tick = () => vi.advanceTimersByTimeAsync(WATCH_POLL_MS);

describe("the watcher (#92)", () => {
	it("delivers SETTLED with the last clean lines when a prompted agent settles", async () => {
		const s = stub("working", " OK\n done\n");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		expect(notices).toEqual([]);
		s.status = "idle";
		await tick();
		expect(notices).toHaveLength(1);
		expect(notices[0].split("\n")).toEqual(["SETTLED idle worker w2:p1", "OK", "done"]);
		expect(s.client.readAgent).toHaveBeenCalledWith("worker", { rawLines: rawWindowFor(WATCHER_LINES) });
	});

	it("sees the settle of a turn shorter than the poll: a prompted launch is working from its first poll", async () => {
		const s = stub("idle");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		expect(notices[0].split("\n")[0]).toBe("SETTLED idle worker w2:p1");
	});

	it("carries at most twelve clean lines", async () => {
		const s = stub("working", Array.from({ length: 40 }, (_, i) => ` line ${i + 1}\n`).join(""));
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.status = "done";
		await tick();
		expect(notices[0].split("\n")).toHaveLength(1 + WATCHER_LINES);
		expect(notices[0].split("\n").at(-1)).toBe("line 40");
	});

	it("suppresses a settle the anti-blip re-read does not confirm", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.status = "idle";
		s.client.getAgent.mockResolvedValueOnce(info("idle")).mockResolvedValueOnce(info("working"));
		await tick();
		expect(notices).toEqual([]);
		await tick();
		expect(notices).toHaveLength(1);
		expect(notices[0].split("\n")[0]).toBe("SETTLED idle worker w2:p1");
	});

	it("delivers BLOCKED and never closes", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.status = "blocked";
		await tick();
		expect(notices[0].split("\n")[0]).toBe("BLOCKED worker w2:p1");
		expect(s.client.closeWorkspace).not.toHaveBeenCalled();
		expect(launches.live()).toHaveLength(1);
	});

	it("delivers GONE without lines, stops watching, and keeps the record live for herdr_close", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.error = gone();
		await tick();
		expect(notices).toEqual(["GONE worker w2:p1"]);
		expect(s.client.readAgent).not.toHaveBeenCalled();
		const polls = s.client.getAgent.mock.calls.length;
		await tick();
		await tick();
		expect(s.client.getAgent.mock.calls.length).toBe(polls);
		expect(launches.find("worker")).toBeDefined();
	});

	it("decides nothing on a failed poll", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		s.error = new Error("socket closed");
		await tick();
		await tick();
		expect(notices).toEqual([]);
		expect(launches.find("worker")).toBeDefined();
		s.error = undefined;
		s.status = "idle";
		await tick();
		expect(notices[0].split("\n")[0]).toBe("SETTLED idle worker w2:p1");
	});

	it("delivers TIMEOUT after the duration and keeps the tab (close never acts on it)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 60_000, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		await vi.advanceTimersByTimeAsync(58_000);
		expect(notices).toEqual([]);
		await tick();
		expect(notices[0].split("\n")[0]).toBe("TIMEOUT worker w2:p1");
		expect(s.client.closeWorkspace).not.toHaveBeenCalled();
		expect(launches.live()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(notices).toHaveLength(1);
	});

	it("after a TIMEOUT the later settle is still told and the clock re-arms on the next turn", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 60_000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await vi.advanceTimersByTimeAsync(62_000);
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w2:p1"]);
		s.status = "idle";
		await tick();
		s.status = "working";
		await tick();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w2:p1", "SETTLED idle worker w2:p1", "TIMEOUT worker w2:p1"]);
	});

	it("reads the visible screen of a working agent when TIMEOUT finds herdr refusing its history", async () => {
		const s = stub("working", "visible screen");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 1000 });
		const notices: string[] = [];
		s.client.readAgent.mockRejectedValue(new HerdrMethodError("agent.read", "agent_not_idle", "agent is working"));
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await vi.advanceTimersByTimeAsync(4000);
		expect(notices[0].split("\n")).toEqual(["TIMEOUT worker w2:p1", "visible screen"]);
		expect(s.client.readPane).toHaveBeenCalledWith(PANE, expect.objectContaining({ source: "visible" }));
	});

	it("closes what was launched on a clean settle when close was asked", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.status = "done";
		await tick();
		expect(notices[0].split("\n")).toEqual(["SETTLED done worker w2:p1", "OK", "CLOSED workspace w2"]);
		expect(s.client.closeWorkspace).toHaveBeenCalledWith("w2");
		expect(launches.live()).toEqual([]);
	});

	it("keeps the record live when that close fails", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		s.client.closeWorkspace.mockRejectedValue(new Error("herdr says no"));
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await tick();
		s.status = "idle";
		await tick();
		expect(notices[0].split("\n").at(-1)).toBe("⚠ worker NO cerrado — herdr says no; sigue siendo de esta sesión: ciérralo con herdr_close");
		expect(launches.find("worker")).toBeDefined();
	});

	it("an unprompted launch has no clock and no settle until it works", async () => {
		const s = stub("idle");
		const launches = new LaunchRegistry();
		record(launches, { timeoutMs: 1000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text) }).start();
		await vi.advanceTimersByTimeAsync(5000);
		expect(notices).toEqual([]);
		s.status = "working";
		await tick();
		s.status = "idle";
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["SETTLED idle worker w2:p1"]);
	});

	it("stops with the session: nothing is polled after stop", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const watcher = createWatcher({ client: s.client, launches, deliver: () => {} });
		watcher.start();
		await tick();
		watcher.stop();
		const polls = s.client.getAgent.mock.calls.length;
		await tick();
		await tick();
		expect(s.client.getAgent.mock.calls.length).toBe(polls);
	});
});


describe("advance: v1's rules per record", () => {
	const now = 1_000_000;
	const w = (last?: AgentStatus, deadline?: number): Watched => ({ last, deadline });
	const none = { kind: "none" };

	it("a first reading is only a baseline", () => {
		const s = w();
		expect(advance(s, "idle", { now, timeoutMs: 5000 })).toEqual(none);
		expect(s).toEqual({ last: "idle", deadline: undefined });
	});

	it("arms the clock when the agent starts working, once", () => {
		const s = w("idle");
		expect(advance(s, "working", { now, timeoutMs: 5000 })).toEqual(none);
		expect(s).toEqual({ last: "working", deadline: now + 5000 });
		expect(advance(s, "working", { now: now + 1000, timeoutMs: 5000 })).toEqual(none);
		expect(s.deadline).toBe(now + 5000);
	});

	it("no timeout asked, no clock", () => {
		const s = w("idle");
		advance(s, "working", { now, timeoutMs: undefined });
		expect(s.deadline).toBeUndefined();
	});

	it("settles from working only, disarming the clock", () => {
		const s = w("working", now);
		expect(advance(s, "done", { now, timeoutMs: 5000 })).toEqual({ kind: "settled", state: "done" });
		expect(s).toEqual({ last: "done", deadline: undefined });
		const b = w("blocked");
		expect(advance(b, "idle", { now, timeoutMs: 5000 })).toEqual(none);
		expect(b).toEqual({ last: "idle", deadline: undefined });
	});

	it("blocked is told from working only, and keeps the clock running", () => {
		const s = w("working", now);
		expect(advance(s, "blocked", { now, timeoutMs: 5000 })).toEqual({ kind: "blocked" });
		expect(s).toEqual({ last: "blocked", deadline: now });
		const i = w("idle");
		expect(advance(i, "blocked", { now, timeoutMs: 5000 })).toEqual(none);
	});

	it("working again after blocked re-arms the clock", () => {
		const s = w("blocked");
		advance(s, "working", { now, timeoutMs: 5000 });
		expect(s.deadline).toBe(now + 5000);
	});

	it("unknown changes nothing", () => {
		const s = w("working", now + 1000);
		expect(advance(s, "unknown", { now, timeoutMs: 5000 })).toEqual(none);
		expect(s).toEqual({ last: "working", deadline: now + 1000 });
	});

	it("times out when the deadline passes while the agent works, once", () => {
		const s = w("working", now - 1);
		expect(advance(s, "working", { now, timeoutMs: 5000 })).toEqual({ kind: "timeout" });
		expect(s.deadline).toBeUndefined();
		expect(advance(s, "working", { now: now + 10_000, timeoutMs: 5000 })).toEqual(none);
	});

	it("a settle on the tick the deadline passes wins over the timeout", () => {
		const s = w("working", now - 1);
		expect(advance(s, "idle", { now, timeoutMs: 5000 })).toEqual({ kind: "settled", state: "idle" });
	});
});
