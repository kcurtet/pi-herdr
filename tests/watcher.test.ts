import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HerdrMethodError } from "../src/errors.ts";
import type { Git } from "../src/intents/worktree.ts";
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

/** No worktree in these tests: git answers nothing, and no close ever asks it. */
const NO_GIT: Git = { run: async () => ({ code: 1, stdout: "", stderr: "" }) };

/** An in-memory herdr for one agent: what the next `agent.get` answers and what every read returns; `error`, once set, is thrown by every `agent.get`. */
class Stub {
	status: AgentStatus;
	output: string;
	error: Error | undefined;
	/** NUT-64: where `agent.get` answers the agent — the pane it was launched in, or another one once it was moved. */
	where: Pick<AgentInfo, "pane_id" | "tab_id" | "workspace_id">;
	readonly client: StubClient;

	constructor(status: AgentStatus, output: string) {
		this.status = status;
		this.output = output;
		this.error = undefined;
		this.where = { pane_id: PANE, tab_id: "w2:t1", workspace_id: "w2" };
		this.client = {
			getAgent: vi.fn(async () => {
				if (this.error) throw this.error;
				return { ...info(this.status), ...this.where };
			}),
			readAgent: vi.fn(async () => read(this.output)),
			readPane: vi.fn(async () => read(this.output)),
			closeTab: vi.fn(async () => {}),
			closePane: vi.fn(async () => {}),
			closeWorkspace: vi.fn(async () => {}),
			removeWorktree: vi.fn(async () => ({ workspaceId: "w9", path: "/nowhere", forced: false })),
			// NUT-151: asked only for a record with a repo workspace (none here).
			snapshot: vi.fn(async () => {
				throw new Error("not asked");
			}),
		};
	}
}

const stub = (status: AgentStatus, output = " OK\n"): Stub => new Stub(status, output);

interface WatchOptions {
	/** Its task was submitted: working from the start, its clock (if any) running from `promptedAt`. */
	prompted?: boolean;
	/** When the prompt went (ms); a prompted record gets the fake `now` unless it says so. */
	promptedAt?: number;
	timeoutMs?: number;
	close?: boolean;
	name?: string;
}

/** A launched agent this session owns: `worker`, a workspace of its own. */
function record(launches: LaunchRegistry, opts: WatchOptions = {}): LaunchRecord {
	const { prompted, ...rest } = opts;
	const rec = launches.add({ name: "worker", topology: "workspace", cwd: "/tmp", createdAt: 1, ...(prompted ? { prompted: true, promptedAt: Date.now() } : {}), ...rest });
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		expect(notices[0].split("\n")[0]).toBe("SETTLED idle worker w2:p1");
	});

	it("a delivery that throws is swallowed: no unhandled rejection, and the next notice still goes out", async () => {
		const s = stub("idle", " ok\n");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		const notices: string[] = [];
		let refuse = true;
		createWatcher({
			client: s.client,
			launches,
			deliver: (text) => {
				if (refuse) throw new Error("the session is gone");
				notices.push(text);
			},
			git: NO_GIT,
		})
			.start();
		try {
			await tick();
			s.status = "working";
			await tick();
			refuse = false;
			s.status = "blocked";
			await tick();
			// The rejection, if any, is reported once this macrotask ends: yield once with the real loop.
			vi.useRealTimers();
			await new Promise<void>((resolve) => setImmediate(resolve));
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
		expect(unhandled).toEqual([]);
		expect(notices.map((text) => text.split("\n")[0])).toEqual(["BLOCKED worker w2:p1"]);
	});

	it("the timer never keeps the process alive: one interval at the poll's period, unref'd once", () => {
		const unref = vi.fn();
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref } as unknown as NodeJS.Timeout);
		try {
			const s = stub("working");
			const launches = new LaunchRegistry();
			record(launches, { prompted: true });
			const watcher = createWatcher({ client: s.client, launches, deliver: () => {}, git: NO_GIT });
			watcher.start();
			watcher.start();
			expect(setIntervalSpy).toHaveBeenCalledTimes(1);
			expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(WATCH_POLL_MS);
			expect(unref).toHaveBeenCalledTimes(1);
		} finally {
			setIntervalSpy.mockRestore();
		}
	});

	it("carries at most twelve clean lines", async () => {
		const s = stub("working", Array.from({ length: 40 }, (_, i) => ` line ${i + 1}\n`).join(""));
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.error = gone();
		await tick();
		expect(notices).toEqual(["GONE worker w2:p1"]);
		expect(s.client.readAgent).not.toHaveBeenCalled();
		const polls = s.client.getAgent.mock.calls.length;
		await tick();
		await tick();
		expect(s.client.getAgent.mock.calls.length).toBe(polls);
		// Still this session's — and gone on the record (NUT-169): written so the next instance skips it too and still closes it.
		expect(launches.find("worker")).toMatchObject({ name: "worker", status: "gone" });
	});

	it("never tells GONE for a record herdr_close ended while its read was in flight: nothing is delivered or marked, the record stays closed (NUT-197)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		const rec = record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		// The next poll hangs on worker's question; herdr_close ends the record while it is out, and herdr's answer is then the gone error.
		let answer: (err: Error) => void = () => {};
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((_, reject) => (answer = reject)));
		await tick();
		launches.markClosed(rec);
		answer(gone());
		await vi.advanceTimersByTimeAsync(0);
		expect(notices).toEqual([]);
		expect(rec.status).toBe("closed");
		expect(launches.find("worker")).toBeUndefined();
	});

	it("never tells GONE for a record whose close began while its read was in flight: the status is `closing` when herdr answers gone, nothing is marked or delivered, the close ends closed (NUT-204)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		const rec = record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		// The poll hangs on worker's question; herdr_close begins — the record is closing while its removal is out — and herdr's answer to the poll is then the gone error.
		let answer: (err: Error) => void = () => {};
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((_, reject) => (answer = reject)));
		await tick();
		launches.markClosing(rec);
		expect(rec.status).toBe("closing");
		answer(gone());
		await vi.advanceTimersByTimeAsync(0);
		expect(notices).toEqual([]);
		expect(rec.status).toBe("closing");
		// A closing record is never polled again.
		const polls = s.client.getAgent.mock.calls.length;
		await tick();
		expect(s.client.getAgent.mock.calls.length).toBe(polls);
		launches.markClosed(rec);
	});

	it("a read that still answers while the record began closing is not told either: no settle, no lines (NUT-204)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		const rec = record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		// The read hangs; herdr_close begins while it is out, and herdr's answer is then a settle candidate — never re-read.
		let answer: (info: AgentInfo) => void = () => {};
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((resolve) => (answer = resolve)));
		await tick();
		launches.markClosing(rec);
		answer({ ...info("idle"), ...s.where });
		await vi.advanceTimersByTimeAsync(0);
		expect(notices).toEqual([]);
		expect(s.client.getAgent).toHaveBeenCalledTimes(2);
		expect(s.client.readAgent).not.toHaveBeenCalled();
	});

	it("a close that begins while the anti-blip re-read is out is told nothing either: no SETTLED for a record that is closing (NUT-204)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		const rec = record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		// The poll's read and its re-read both hang; herdr_close begins while the re-read is out.
		let answer: (info: AgentInfo) => void = () => {};
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((resolve) => (answer = resolve)));
		await tick();
		answer({ ...info("idle"), ...s.where });
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((resolve) => (answer = resolve)));
		await vi.advanceTimersByTimeAsync(0);
		expect(s.client.getAgent).toHaveBeenCalledTimes(3);
		launches.markClosing(rec);
		answer({ ...info("idle"), ...s.where });
		await vi.advanceTimersByTimeAsync(0);
		expect(notices).toEqual([]);
		expect(s.client.readAgent).not.toHaveBeenCalled();
	});

	it("decides nothing on a failed poll", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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

	it("delivers TIMEOUT after the duration, counted from the prompt, and keeps the tab (close never acts on it)", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 60_000, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		await vi.advanceTimersByTimeAsync(56_000);
		expect(notices).toEqual([]);
		await tick();
		expect(notices[0].split("\n")[0]).toBe("TIMEOUT worker w2:p1");
		expect(s.client.closeWorkspace).not.toHaveBeenCalled();
		expect(launches.live()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(notices).toHaveLength(1);
	});

	it("the clock starts at the prompt, not at the first poll: TIMEOUT lands at promptedAt + timeoutMs", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		// Prompted 10 s before the watcher's first poll: the deadline is 20 s from now, not 32 (a poll's clock would say so).
		record(launches, { prompted: true, timeoutMs: 30_000, promptedAt: Date.now() - 10_000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await vi.advanceTimersByTimeAsync(18_000);
		expect(notices).toEqual([]);
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w2:p1"]);
	});

	it("after a TIMEOUT the later settle is still told; the clock was the prompt's, once, and does not re-arm on the next turn", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 60_000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await vi.advanceTimersByTimeAsync(62_000);
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w2:p1"]);
		s.status = "idle";
		await tick();
		s.status = "working";
		await tick();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["TIMEOUT worker w2:p1", "SETTLED idle worker w2:p1"]);
	});

	it("BLOCKED keeps the original deadline: the resume is not re-armed and TIMEOUT lands on the prompt's clock", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 10_000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.status = "blocked";
		await tick();
		s.status = "working";
		await tick();
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["BLOCKED worker w2:p1"]);
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["BLOCKED worker w2:p1", "TIMEOUT worker w2:p1"]);
	});

	it("reads the visible screen of a working agent when TIMEOUT finds herdr refusing its history", async () => {
		const s = stub("working", "visible screen");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, timeoutMs: 1000 });
		const notices: string[] = [];
		s.client.readAgent.mockRejectedValue(new HerdrMethodError("agent.read", "agent_not_idle", "agent is working"));
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await vi.advanceTimersByTimeAsync(4000);
		expect(notices[0].split("\n")).toEqual(["TIMEOUT worker w2:p1", "visible screen"]);
		expect(s.client.readPane).toHaveBeenCalledWith(PANE, expect.objectContaining({ source: "visible" }));
	});

	it("closes what was launched on a clean settle when close was asked", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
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
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.status = "idle";
		await tick();
		expect(notices[0].split("\n").at(-1)).toBe("⚠ worker NOT closed — herdr says no; it is still this session's: retry");
		expect(launches.find("worker")).toBeDefined();
	});

	it("never polls or tells an unprompted launch, clock or not: it is the user's, not the launcher's", async () => {
		const s = stub("idle");
		const launches = new LaunchRegistry();
		record(launches, { timeoutMs: 1000 });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		s.status = "working";
		await tick();
		s.status = "idle";
		await tick();
		await vi.advanceTimersByTimeAsync(5000);
		expect(s.client.getAgent).not.toHaveBeenCalled();
		expect(s.client.readAgent).not.toHaveBeenCalled();
		expect(notices).toEqual([]);
	});

	it("stops with the session: nothing is polled after stop", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const watcher = createWatcher({ client: s.client, launches, deliver: () => {}, git: NO_GIT });
		watcher.start();
		await tick();
		watcher.stop();
		const polls = s.client.getAgent.mock.calls.length;
		await tick();
		await tick();
		expect(s.client.getAgent.mock.calls.length).toBe(polls);
	});

	it("stop() stops a poll in flight: nothing is delivered or thrown after it, and the next record is never asked", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		record(launches, { prompted: true, name: "other" });
		const notices: string[] = [];
		let stopped = false;
		// After session_shutdown pi is stale: a deliver then throws — the unhandled rejection this test is about.
		const watcher = createWatcher({
			client: s.client,
			launches,
			deliver: (text) => {
				if (stopped) throw new Error("stale pi: the session is gone");
				notices.push(text);
			},
			git: NO_GIT,
		});
		watcher.start();
		await tick();
		const polls = s.client.getAgent.mock.calls.length;
		// The next poll hangs on worker's question; the session ends while it is out.
		s.status = "idle";
		let answer: (value: AgentInfo) => void = () => {};
		s.client.getAgent.mockImplementationOnce(() => new Promise<AgentInfo>((resolve) => (answer = resolve)));
		await tick();
		stopped = true;
		watcher.stop();
		answer(info("idle"));
		await vi.advanceTimersByTimeAsync(0);
		expect(notices).toEqual([]);
		expect(s.client.readAgent).not.toHaveBeenCalled();
		expect(s.client.getAgent.mock.calls.length).toBe(polls + 1);
	});
});

describe("a moved agent is followed by name (NUT-64)", () => {
	/** Where `herdr_layout move` lands the pane: a new tab of another workspace, the pane renumbered. */
	const ELSEWHERE = { pane_id: "w5Q:p6W", tab_id: "w5Q:t6W", workspace_id: "w5Q" };

	it("is told MOVED first — name, old pane, new pane — and the record follows: what herdr_close closes by name and herdr_status marks is the pane it is in now", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.where = ELSEWHERE;
		await tick();
		expect(notices).toEqual(["MOVED worker w2:p1 w5Q:p6W"]);
		expect(launches.find("worker")).toMatchObject({ name: "worker", status: "live", paneId: "w5Q:p6W", tabId: "w5Q:t6W", workspaceId: "w5Q", topology: "pane", targetId: "w5Q:p6W", previousPaneId: "w2:p1" });
		// Told once: the next poll finds the record where the agent is, and the output is read by name as before.
		await tick();
		expect(notices).toHaveLength(1);
		expect(s.client.readAgent).not.toHaveBeenCalled();
	});

	it("keeps being followed: the later settle carries the new pane, and GONE comes only when the name is gone — with the current pane", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.where = ELSEWHERE;
		await tick();
		s.status = "idle";
		await tick();
		expect(notices.map((n) => n.split("\n")[0])).toEqual(["MOVED worker w2:p1 w5Q:p6W", "SETTLED idle worker w5Q:p6W"]);
		expect(notices[1].split("\n")).toEqual(["SETTLED idle worker w5Q:p6W", "OK"]);
		s.error = gone();
		await tick();
		expect(notices[2]).toBe("GONE worker w5Q:p6W");
		expect(launches.find("worker")).toMatchObject({ status: "gone", paneId: "w5Q:p6W" });
	});

	it("a MOVED notice does not consume the settle: the poll that sees the move and the settle tells both, MOVED first", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.where = ELSEWHERE;
		s.status = "done";
		await tick();
		expect(notices).toEqual(["MOVED worker w2:p1 w5Q:p6W", "SETTLED done worker w5Q:p6W\nOK"]);
	});

	it("with close: true the settle's close goes to the pane the agent is in now, never to the place it left", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.where = ELSEWHERE;
		await tick();
		s.status = "idle";
		await tick();
		expect(notices[1].split("\n")).toEqual(["SETTLED idle worker w5Q:p6W", "OK", "CLOSED pane w5Q:p6W"]);
		expect(s.client.closePane).toHaveBeenCalledWith("w5Q:p6W");
		expect(s.client.closeWorkspace).not.toHaveBeenCalled();
		expect(launches.live()).toEqual([]);
	});

	it("a move into another tab of the SAME workspace keeps the pane id: MOVED with the pane twice, the record's tab follows, and the close goes to the pane it is in — never to the tab it left", async () => {
		const s = stub("working");
		const launches = new LaunchRegistry();
		record(launches, { prompted: true, close: true });
		const notices: string[] = [];
		createWatcher({ client: s.client, launches, deliver: (text) => notices.push(text), git: NO_GIT }).start();
		await tick();
		s.where = { pane_id: PANE, tab_id: "w2:t9", workspace_id: "w2" };
		await tick();
		expect(notices).toEqual(["MOVED worker w2:p1 w2:p1"]);
		expect(launches.find("worker")).toMatchObject({ topology: "pane", targetId: PANE, paneId: PANE, tabId: "w2:t9", workspaceId: "w2" });
		s.status = "idle";
		await tick();
		expect(notices[1].split("\n").at(-1)).toBe("CLOSED pane w2:p1");
		expect(s.client.closePane).toHaveBeenCalledWith(PANE);
		expect(s.client.closeTab).not.toHaveBeenCalled();
	});
});


describe("advance: v1's rules per record", () => {
	const now = 1_000_000;
	const w = (last?: AgentStatus, deadline?: number): Watched => ({ last, deadline });
	const none = { kind: "none" };

	it("a first reading is only a baseline", () => {
		const s = w();
		expect(advance(s, "idle", now)).toEqual(none);
		expect(s).toEqual({ last: "idle", deadline: undefined });
	});

	it("a working reading arms nothing: the deadline is the seed's, from the prompt", () => {
		const s = w("idle", now + 5000);
		expect(advance(s, "working", now)).toEqual(none);
		expect(s).toEqual({ last: "working", deadline: now + 5000 });
		expect(advance(s, "working", now + 1000)).toEqual(none);
		expect(s.deadline).toBe(now + 5000);
	});

	it("no timeout asked, no clock", () => {
		const s = w("idle");
		advance(s, "working", now);
		expect(s.deadline).toBeUndefined();
	});

	it("settles from working only, disarming the clock", () => {
		const s = w("working", now);
		expect(advance(s, "done", now)).toEqual({ kind: "settled", state: "done" });
		expect(s).toEqual({ last: "done", deadline: undefined });
		const b = w("blocked");
		expect(advance(b, "idle", now)).toEqual(none);
		expect(b).toEqual({ last: "idle", deadline: undefined });
	});

	it("blocked is told from working only, and keeps the clock running", () => {
		const s = w("working", now);
		expect(advance(s, "blocked", now)).toEqual({ kind: "blocked" });
		expect(s).toEqual({ last: "blocked", deadline: now });
		const i = w("idle");
		expect(advance(i, "blocked", now)).toEqual(none);
	});

	it("working again after blocked keeps the original deadline: a resume does not re-arm, and the clock still runs", () => {
		const s = w("blocked", now + 5000);
		expect(advance(s, "working", now + 1000)).toEqual(none);
		expect(s.deadline).toBe(now + 5000);
		expect(advance(s, "working", now + 5000)).toEqual({ kind: "timeout" });
	});

	it("unknown changes nothing", () => {
		const s = w("working", now + 1000);
		expect(advance(s, "unknown", now)).toEqual(none);
		expect(s).toEqual({ last: "working", deadline: now + 1000 });
	});

	it("times out when the deadline passes while the agent works, once", () => {
		const s = w("working", now - 1);
		expect(advance(s, "working", now)).toEqual({ kind: "timeout" });
		expect(s.deadline).toBeUndefined();
		expect(advance(s, "working", now + 10_000)).toEqual(none);
	});

	it("a settle on the tick the deadline passes wins over the timeout", () => {
		const s = w("working", now - 1);
		expect(advance(s, "idle", now)).toEqual({ kind: "settled", state: "idle" });
	});
});
