import { afterEach, describe, expect, it } from "vitest";
import { tick, waitUntil } from "./wait.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { gitRunner } from "../src/git.ts";
import { fakeRegistry } from "./fake-model-registry.ts";
import { launch, type LaunchEnv } from "../src/intents/launch.ts";
import { revive } from "../src/intents/revive.ts";
import { status } from "../src/intents/status.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { startFakeHerdr, withoutSession, type FakeHerdr } from "./fake-herdr.ts";
import { createWatcher } from "../src/watcher/watcher.ts";
import type { LaunchRecord } from "../src/session/launches.ts";

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Rig {
	client: HerdrClient;
	launches: LaunchRegistry;
	env: Record<string, string | undefined>;
	selfDir: string;
	run(args: Record<string, unknown>): ReturnType<typeof launch>;
	revive(args: Record<string, unknown>): ReturnType<typeof revive>;
}

function rig(server: FakeHerdr): Rig {
	const herdrEnv = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const base = mkdtempSync(join(tmpdir(), "herdr-revive-"));
	tmpDirs.push(base);
	const selfDir = join(base, "self", "index.ts");
	mkdirSync(join(base, "self"), { recursive: true });
	const client = createClient({ env: herdrEnv });
	const launches = new LaunchRegistry();
	const env: LaunchEnv = { env: herdrEnv, cwd: "/tmp", launches, git: { run: gitRunner }, agentDir: join(base, "agent"), selfExtension: selfDir, promptsDir: join(base, "prompts"), modelRegistry: fakeRegistry() };
	return { client, launches, env: herdrEnv, selfDir, run: (args) => launch(client, args, env), revive: (args) => revive(client, args as never, env) };
}

const started = (): string[] => (fake!.requests.find((r) => r.method === "agent.start")?.params.args as string[]);
const lastStarted = (): string[] => (fake!.requests.filter((r) => r.method === "agent.start").at(-1)?.params.args as string[]);
const methods = (server: FakeHerdr): string[] => server.requests.map((r) => r.method);
const lastPrompt = (): string => String(fake!.requests.filter((r) => r.method === "agent.prompt").at(-1)?.params.text);
const TRAILER = '---\n[herdr] Orchestrator: alpha — to ask, herdr_ask({ to: "alpha" }); to report without blocking, herdr_send({ to: "alpha" }). Answer briefly, only the answer.';

const settledBuilder = async (r: Rig): Promise<{ first: LaunchRecord; result: Awaited<ReturnType<typeof launch>> }> => {
	const result = await r.run({ task: "build NUT-215", name: "builder", cwd: "/tmp" });
	return { first: r.launches.live()[0], result };
};

/** A builder that launched, then died the way `death` says. */
async function deadBuilder(r: Rig, death: "agent gone, pane open" | "pi on the error" | "pane closed" = "agent gone, pane open"): Promise<{ first: Awaited<ReturnType<LaunchEnv["launches"]["live"]>>[number]; result: Awaited<ReturnType<typeof launch>> }> {
	const result = await r.run({ task: "build NUT-215", name: "builder", cwd: "/tmp" });
	const first = r.launches.live()[0];
	if (death === "agent gone, pane open") fake!.removeAgent(result.paneId);
	if (death === "pi on the error") fake!.setStatus(result.paneId, "unknown");
	if (death === "pane closed") fake!.removePane(result.paneId);
	return { first, result };
}

describe("NUT-237: herdr_launch opens a session and the record keeps its id", () => {
	it("the child's argv begins with --session-id <uuid v4>; the record carries the same sessionId and the argv", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "responde solo OK", cwd: "/tmp" });
		const args = started();
		expect(args.slice(0, 2)[0]).toBe("--session-id");
		expect(args.slice(0, 2)[1]).toMatch(UUID);
		expect(r.launches.live()[0]).toMatchObject({ name: "responde-solo", sessionId: args[1], piArgs: args });
		expect(result.name).not.toBe("");
	});

	it("a kind ≠ pi takes no pi flag: no --session-id, no sessionId on the record", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "hola", name: "claude1", kind: "claude", cwd: "/tmp" });
		expect(started()).toEqual([]);
		expect(r.launches.live()[0]?.sessionId).toBeUndefined();
	});
});

describe("NUT-237: herdr_revive, case 1 — the agent stopped but its pane is still open", () => {
	it("agent gone, pane open: the agent starts in ITS pane, no pane.close (NUT-245); the same name in the same workspace and cwd, the text goes with the frame, the record is replaced, SETTLED arrives", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const delivered: string[] = [];
		const watcher = createWatcher({ client: r.client, launches: r.launches, deliver: (text) => delivered.push(text), git: { run: gitRunner }, pollMs: 20 });
		watcher.start();
		try {
			const { first, result: old } = await deadBuilder(r);
			const before = fake.requests.length;
			const result = await r.revive({ name: "builder", text: "a 429 cut you; continue NUT-215 from git status --short" });
			expect(methods(fake).slice(before).filter((m) => m !== "session.snapshot")).toEqual(["agent.start", "agent.get", "agent.prompt"]);
			expect(fake.requests.slice(before).find((q) => q.method === "agent.start")?.params).toMatchObject({ pane_id: old.paneId, name: "builder" });
			// The dead run's argv, the session flag swapped: `--session <id>` resumes the exact session.
			const args = lastStarted();
			expect(args.slice(2)).toEqual(withoutSession(started()));
			expect(args.slice(0, 2)).toEqual(["--session", first.sessionId]);
			expect(args).not.toContain("--continue");
			expect(lastPrompt()).toBe(`[revived by alpha — your previous run stopped; your context is the session's]\na 429 cut you; continue NUT-215 from git status --short\n\n${TRAILER}`);
			expect(result).toMatchObject({ name: "builder", paneId: old.paneId, cwd: "/tmp", workspaceId: "w1", blocked: false, session: { kind: "resumed", id: first.sessionId } });
			expect(result.paneId).toBe(old.paneId);
			expect(fake.requests.filter((q) => q.method === "pane.close" || q.method === "tab.close")).toEqual([]);
			expect(result.text).toContain(`Revived builder in ${old.paneId} (tab ${result.tabId} in workspace w1 · cwd /tmp). started in its pane ${old.paneId}. Session ${first.sessionId} resumed`);
			// The dead record is replaced: one live record, the same name, a new one.
			const live = r.launches.live();
			expect(live).toHaveLength(1);
			expect(live[0]).not.toBe(first);
			expect(live[0]).toMatchObject({ name: "builder", paneId: result.paneId, prompted: true, sessionId: first.sessionId, status: "live" });
			expect(first.status).toBe("closed");
			// The watcher follows the new record: the fake's agent is idle, so a settle is told.
			await waitUntil(() => delivered.some((d) => d.startsWith(`SETTLED idle builder ${result.paneId}\n`)), "the revived agent's SETTLED");
			expect(delivered.some((d) => d.startsWith(`SETTLED idle builder ${result.paneId}\n`))).toBe(true);
			// herdr_status still answers on the name.
			expect(await status(r.client, { scope: "builder" }, { home: "/home/u", launched: live })).toContain("builder");
		} finally {
			watcher.stop();
		}
	});

	it("pi sitting on the error (status unknown): a live agent of the record's name gets a new turn in its pane — one prompt with the frame, no start, nothing closed (NUT-246)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first, result: old } = await deadBuilder(r, "pi on the error");
		const before = fake.requests.length;
		const result = await r.revive({ name: "builder", text: "continue" });
		expect(fake.requests.slice(before).map((q) => q.method).filter((m) => m !== "session.snapshot")).toEqual(["agent.prompt"]);
		expect(lastPrompt()).toBe(`[revived by alpha — your previous run settled; the text below is a new turn in this pane]\ncontinue\n\n${TRAILER}`);
		expect(result.paneId).toBe(old.paneId);
		expect(fake.requests.filter((q) => q.method === "pane.close" || q.method === "tab.close")).toEqual([]);
		expect(r.launches.live()).toEqual([first]);
	});
});

describe("NUT-246: the fake refuses agent.start under a live name, as the real server does", () => {
	it("a start in the pane of a live agent carrying the name answers agent_name_taken, whatever its status, and replaces nothing", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first, result: old } = await settledBuilder(r);
		for (const state of ["idle", "done"] as const) {
			fake.setStatus(old.paneId, state);
			await expect(r.client.startAgent({ name: "builder", kind: "pi", paneId: old.paneId, args: [], timeoutMs: 60_000 })).rejects.toThrow(/agent_name_taken/);
		}
		expect(fake.snapshot().agents.filter((a) => a.name === "builder")).toHaveLength(1);
		expect(r.launches.live()).toEqual([first]);
	});
});

describe("NUT-245: a reused pane names its own workspace", () => {
	it("the dead pane moved to another workspace: the agent starts there and the note names that workspace, not the record's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first, result: old } = await deadBuilder(r);
		const snap = fake.snapshot();
		const recWs = snap.panes.find((p) => p.pane_id === old.paneId)!.workspace_id;
		const other = snap.workspaces.find((w) => w.workspace_id !== recWs);
		expect(other).toBeDefined();
		fake.setSnapshot({ ...snap, panes: snap.panes.map((p) => (p.pane_id === old.paneId ? { ...p, workspace_id: other!.workspace_id } : p)) });
		const result = await r.revive({ name: "builder", text: "continue" });
		expect(result.paneId).toBe(old.paneId);
		expect(result.text).toContain(`Revived builder in ${old.paneId} (tab ${result.tabId} in workspace ${other!.workspace_id} · cwd /tmp)`);
		expect(result.text).not.toContain("is gone)");
	});
});

describe("NUT-237: herdr_revive, case 2 — the pane is closed and the checkout is on disk", () => {
	it("record gone, its pane id absent: a new pane, said (NUT-245); the same name in the worktree's workspace; the old clock does not carry over, `timeout` is the new one", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r, "pane closed");
		r.launches.markGone(first);
		first.timeoutMs = 123_000;
		const result = await r.revive({ name: "builder", text: "continue", timeout: "45m" });
		expect(methods(fake)).not.toContain("pane.close");
		expect(lastStarted().slice(0, 2)).toEqual(["--session", first.sessionId]);
		expect(fake.requests.filter((q) => q.method === "tab.create").at(-1)?.params).toEqual({ cwd: "/tmp", label: "builder", workspace_id: "w1", focus: false });
		expect(methods(fake)).toContain("tab.create");
		expect(result.text).toContain(`pane ${first.paneId} was gone: new pane ${result.paneId}`);
		expect(r.launches.live()[0]).toMatchObject({ name: "builder", status: "live", timeoutMs: 45 * 60_000 });
		expect(result.text).toContain("Timeout 45m");
	});

	it("the record's workspace is gone too: the tab opens in the launcher's, said", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The launch in a workspace of its own, which then vanishes with its pane (herdr restart).
		const old = await r.run({ task: "t", name: "builder", cwd: "/tmp", topology: "workspace" });
		const first = r.launches.live()[0];
		expect(first.workspaceId).not.toBe("w1");
		fake.removePane(old.paneId);
		fake.setSnapshot({ ...fake.snapshot(), workspaces: fake.snapshot().workspaces.filter((w) => w.workspace_id !== first.workspaceId) });
		const result = await r.revive({ name: "builder", text: "continue" });
		expect(result.workspaceId).toBe("w1");
		expect(result.text).toContain(`tab ${result.tabId} in the launcher's workspace w1 (its own, ${first.workspaceId}, is gone)`);
	});
});

describe("NUT-237: the session is exact, never guessed", () => {
	it("a record without sessionId is revived with a fresh --session-id, never --continue, and the answer says so", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await deadBuilder(r);
		delete r.launches.live()[0].sessionId;
		const result = await r.revive({ name: "builder", text: "continue" });
		const args = lastStarted();
		expect(args.slice(0, 2)[0]).toBe("--session-id");
		expect(args.slice(0, 2)[1]).toMatch(UUID);
		expect(args).not.toContain("--continue");
		expect(args).not.toContain("--session");
		expect(result.session?.kind).toBe("fresh");
		expect(result.text).toContain("Revived without a session: the record has none");
		expect(lastPrompt()).toContain("[revived by alpha — your previous run stopped; you start without your previous context]");
	});

	it("a pre-NUT-237 record (no carriesSelf, no argv) whose default argv injects -e <self> gets the trailer as at its launch", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// A self extension that exists, so the default argv names it.
		mkdirSync(dirname(r.selfDir), { recursive: true });
		writeFileSync(r.selfDir, "// self\n");
		const { first } = await deadBuilder(r);
		delete first.carriesSelf;
		delete first.piArgs;
		await r.revive({ name: "builder", text: "continue" });
		expect(lastStarted().some((a, i, all) => a === "-e" && all[i + 1] === r.selfDir)).toBe(true);
		expect(lastPrompt()).toMatch(/\n\n---\n\[herdr\] Orchestrator: alpha/);
	});

	it("session:false → a fresh session id, the same checkout, the old one left alone", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r);
		const result = await r.revive({ name: "builder", text: "continue", session: false });
		const args = lastStarted();
		expect(args.slice(0, 2)[0]).toBe("--session-id");
		expect(args.slice(0, 2)[1]).not.toBe(first.sessionId);
		expect(args[1]).toMatch(UUID);
		expect(args).not.toContain("--session");
		expect(result).toMatchObject({ cwd: "/tmp", session: { kind: "fresh", id: args[1] } });
		expect(result.text).toContain("(session:false asked), same checkout");
	});
});

describe("NUT-237: herdr_revive refusals — nothing closed, nothing launched", () => {
	const refusal = async (r: Rig, args: Record<string, unknown>, re: RegExp): Promise<void> => {
		const before = fake!.requests.length;
		await expect(r.revive(args)).rejects.toSatisfy((err: unknown) => err instanceof HerdrToolsError && re.test(err.message));
		expect(fake!.requests.slice(before).map((q) => q.method).filter((m) => m !== "ping" && m !== "session.snapshot")).toEqual([]);
	};

	it("a live agent with that name, blocked, is an error as today: the record stays; a working one takes the text as steering, in place", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first, result } = await settledBuilder(r);
		fake.setStatus(result.paneId, "blocked");
		await refusal(r, { name: "builder", text: "continue" }, /a live agent with that name already exists \(blocked in/);
		expect(first.status).toBe("live");
		fake.setStatus(result.paneId, "working");
		const before = fake.requests.length;
		const revived = await r.revive({ name: "builder", text: "continue" });
		expect(fake.requests.slice(before).map((q) => q.method).filter((m) => m !== "session.snapshot")).toEqual(["agent.prompt"]);
		expect(lastPrompt()).toContain("[revived by alpha — your previous run settled; the text below is a new turn in this pane]\ncontinue");
		expect(revived.text).toContain("new turn in its pane");
		expect(fake.requests.filter((q) => q.method === "agent.start")).toHaveLength(1);
	});

	it("R1: a record launched as a kind ≠ pi is refused by name and kind — no start with the wrong binary, no note", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "t", name: "builder", cwd: "/tmp", kind: "claude" });
		fake.removeAgent(r.launches.live()[0].paneId);
		await refusal(r, { name: "builder", text: "continue" }, /herdr_revive name "builder" — builder was launched as claude: only pi is revived/);
		expect(lastStarted()).toEqual([]);
	});

	it("R2 (NUT-245): a stranger on the record's pane id → refused naming the holder, nothing typed, nothing closed", async () => {
		// (the refusal helper checks that no method but the snapshot went to herdr)
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r);
		// A stranger sits on the record's pane id (herdr renumbers ids after a restart): the pane is not the record's any more.
		const stranger = { ...fake.snapshot().agents[0], pane_id: first.paneId, name: "stranger" };
		fake.setSnapshot({ ...fake.snapshot(), agents: [...fake.snapshot().agents, stranger] });
		await refusal(r, { name: "builder", text: "continue" }, /herdr_revive name "builder" — pane \S+ is stranger's: not revived/);
		expect(first.status).toBe("live");
	});

	it("R4 (NUT-246): a settled agent (idle, done) gets a NEW TURN in its pane — one agent.prompt with the frame, no agent.start, no pane.close, the record kept and followed, SETTLED after the turn", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const delivered: string[] = [];
		const watcher = createWatcher({ client: r.client, launches: r.launches, deliver: (text) => delivered.push(text), git: { run: gitRunner }, pollMs: 20 });
		watcher.start();
		try {
			const { first, result: old } = await settledBuilder(r);
			fake.worksOnPrompt(old.paneId);
			const recId = first.sessionId;
			for (const state of ["idle", "done"] as const) {
				fake.setStatus(first.paneId, state);
				// Unconditional: the state is set again to what it already was, so nothing observable follows (the watcher polls agent.get
				// whatever the status); the 60 ms lets the launch's own settle be told first — it is not the turn's — before the array is dropped.
				await tick(60);
				delivered.length = 0;
				const before = fake.requests.length;
				const result = await r.revive({ name: "builder", text: `continue (${state})`, ...(state === "done" ? { timeout: "45m" } : {}) });
				const sent = fake.requests.slice(before).filter((q) => q.method !== "session.snapshot");
				// (the watcher's own polls are agent.get)
				expect(sent.map((q) => q.method).filter((m) => m !== "agent.get")).toEqual(["agent.prompt"]);
				const prompt = sent.find((q) => q.method === "agent.prompt")!;
				// Exactly the prompt herdr takes, no `wait`: the watch is the watcher's, never a held request.
				expect(prompt.params).toEqual({ target: "builder", text: `[revived by alpha — your previous run settled; the text below is a new turn in this pane]\ncontinue (${state})\n\n${TRAILER}` });
				expect((await r.client.getAgent("builder")).agent_status).toBe("working");
				expect(fake.requests.filter((q) => q.method === "agent.start").length).toBe(1); // the original launch's, only
				expect(fake.requests.slice(before).filter((q) => q.method === "pane.close" || q.method === "tab.close" || q.method === "tab.create")).toEqual([]);
				expect(fake.requests.filter((q) => q.method === "pane.close" || q.method === "tab.close")).toEqual([]);
				expect(result).toMatchObject({ name: "builder", paneId: old.paneId, tabId: old.tabId, workspaceId: "w1", cwd: "/tmp", blocked: false, session: { kind: "resumed", id: recId } });
				expect(result.text).toContain(`Revived builder in ${old.paneId} (tab ${old.tabId} in workspace w1 · cwd /tmp). new turn in its pane ${old.paneId}: the agent was ${state}`);
				expect(result.text).toContain("its own context, nothing restarted");
				if (state === "done") expect(result.text).toContain("Timeout 45m");
				// The record is the same object, live, followed again: the old clock replaced by the call's.
				const live = r.launches.live();
				expect(live).toEqual([first]);
				expect(first).toMatchObject({ prompted: true, status: "live", sessionId: recId, ...(state === "done" ? { timeoutMs: 45 * 60_000 } : {}) });
				expect(first.promptedAt).toBeGreaterThanOrEqual(Date.now() - 5_000);
				// The turn runs: two polls at least, no SETTLED yet; then the state settles and SETTLED arrives — after the turn.
				await tick(60); // unconditional: it asserts that no SETTLED arrives while the turn runs — a negative, with no condition to wait on (3 polls of the 20 ms watcher)
				expect(delivered.filter((d) => d.startsWith("SETTLED "))).toEqual([]);
				fake.setStatus(first.paneId, state);
				await waitUntil(() => delivered.some((d) => d.startsWith("SETTLED ")), "the turn's SETTLED");
				expect(delivered.filter((d) => d.startsWith("SETTLED ")).map((d) => d.split("\n")[0])).toEqual([`SETTLED ${state} builder ${old.paneId}`]);
			}
		} finally {
				watcher.stop();
		}
	});

	it("R4 (NUT-246): a refused turn (the state changed under the call) leaves the record as it was — nothing started, nothing closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first, result: old } = await settledBuilder(r);
		fake.setStatus(old.paneId, "idle");
		fake.failOnce("agent.prompt", { code: "agent_blocked", message: "blocked under the call" });
		await expect(r.revive({ name: "builder", text: "continue" })).rejects.toThrow(/blocked under the call/);
		expect(r.launches.live()).toEqual([first]);
		expect(fake.requests.filter((q) => q.method === "agent.start" || q.method === "pane.close" || q.method === "tab.close").length).toBe(1);
	});

	it("a closing record is refused with its reason", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r);
		r.launches.markClosing(first);
		await refusal(r, { name: "builder", text: "continue" }, /herdr_close is removing builder right now/);
		expect(first.status).toBe("closing");
	});

	it("a name without a record, and one whose record closed: the merge named, nothing launched", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await refusal(r, { name: "nobody", text: "continue" }, /no launch of this session is named "nobody"/);
		const { first } = await deadBuilder(r);
		r.launches.markClosed(first);
		await refusal(r, { name: "builder", text: "continue" }, /builder is closed — nothing is left to return to; launch a new agent/);
		Object.assign(first, { status: "closed", branch: "builder", base: "main" });
		await refusal(r, { name: "builder", text: "continue" }, /builder is closed — nothing is left to return to \(a worktree launch: branch builder, base main — the merge, if it was merged, is there\)/);
	});

	it("a record whose checkout is gone → the worktree's merge named, nothing launched", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-revive-wt-"));
		tmpDirs.push(dir);
		await r.run({ task: "t", name: "builder", cwd: dir });
		const first = r.launches.live()[0];
		Object.assign(first, { branch: "builder", base: "main" });
		rmSync(dir, { recursive: true, force: true });
		await refusal(r, { name: "builder", text: "continue" }, /builder's checkout .* is gone — nothing to return to \(a worktree launch: branch builder, base main — the merge, if it was merged, is there\)/);
		expect(first.status).toBe("live");
	});

	it("a blank text and a bare-number timeout (a number, not a string — NUT-87) are refused like herdr_launch's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await deadBuilder(r);
		await refusal(r, { name: "builder", text: "  " }, /herdr_revive text — the text is required/);
		await refusal(r, { name: "builder", text: "continue", timeout: 30 }, /herdr_revive timeout — must be a duration: 30s, 45m or 2h/);
	});

	it("R3: a revived builder's record carries branch, base and mainCheckout from the dead one — herdr_close of it runs D7", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await deadBuilder(r);
		const first = r.launches.live()[0];
		Object.assign(first, { branch: "builder", base: "main", mainCheckout: "/repo" });
		const result = await r.revive({ name: "builder", text: "continue" });
		const live = r.launches.live()[0];
		expect(live).toMatchObject({ name: "builder", branch: "builder", base: "main", mainCheckout: "/repo", revived: true, status: "live" });
		expect(result.branch).toBe("builder");
		// D7 at close — the worktree's rule, not a plain tab close: /tmp is no repo, so the branch reads unmerged and the worktree is kept, never removed.
		const { closeTargets } = await import("../src/intents/close.ts");
		const line = await closeTargets({ client: r.client, owned: new OwnedRegistry(), launches: r.launches, env: r.env, git: { run: gitRunner } }, { targets: ["builder"] });
		expect(line).toMatch(/^builder NOT closed — (worktree kept: |git )/); // D7 asked the git questions of the checkout
		expect(fake.requests.filter((q) => q.method === "worktree.remove")).toEqual([]);
		expect(live.status).toBe("live");
	});

	it("R3: a failed revive of a worktree builder removes neither the worktree nor the branch, and closes nothing (its pane was not opened by the revive); the record is given back", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r);
		Object.assign(first, { branch: "builder", base: "main", mainCheckout: "/repo" });
		fake.failOnce("agent.prompt", { code: "pane_gone", message: "prompt refused" });
		await expect(r.revive({ name: "builder", text: "continue" })).rejects.toThrow(/prompt refused/);
		expect(fake.requests.filter((q) => q.method === "worktree.remove")).toEqual([]);
		expect(fake.requests.filter((q) => q.method === "tab.close" || q.method === "pane.close")).toEqual([]);
		expect(first).toMatchObject({ status: "live", branch: "builder" });
		expect(first.revived).toBeUndefined();
		expect(r.launches.live().map((x) => x.name)).toEqual(["builder"]);
	});

	it("a launch that fails in a reused pane gives the record back and closes nothing, so a retry finds it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { first } = await deadBuilder(r);
		fake.failOnce("agent.start", { code: "pane_gone", message: "nope" });
		const panesBefore = fake.snapshot().panes.length;
		await expect(r.revive({ name: "builder", text: "continue" })).rejects.toThrow(/nope/);
		expect(fake.snapshot().panes).toHaveLength(panesBefore);
		expect(first.status).toBe("live");
		expect(r.launches.live().map((x) => x.name)).toEqual(["builder"]);
	});
});
