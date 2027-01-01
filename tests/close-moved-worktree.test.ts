// NUT-241: a worktree launch whose agent was moved out of its workspace — `herdr_close` closes that pane first
// (wherever it lives), then the worktree's workspace and the checkout (D7). A working or blocked agent refuses the
// close; a pane gone already is no error.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitRunner } from "../src/git.ts";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import type { AgentStatus, PaneInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { closeTargets } from "../src/intents/close.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

const GIT_IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@t"];
const git = (cwd: string, ...args: string[]): string => {
	const done = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
	return done.stdout.trim();
};
const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) spawnSync("rm", ["-rf", dir]);
});

interface Rig {
	fake: FakeHerdr;
	client: HerdrClient;
	ws: string;
	/** The worktree's checkout. */
	path: string;
	/** The pane the agent is in NOW, outside the worktree's workspace. */
	now: string;
	/** The launch's record. */
	rec: ReturnType<LaunchRegistry["add"]>;
	close(): Promise<string>;
	/** Answers `session.snapshot` with the launch's agent in the given state. */
	settle(status: AgentStatus): void;
	asked(method: string): unknown[];
}

/** A repository on `main`, its worktree created by the fake herdr (workspace `ws`), the agent `wk` started there and moved by hand to the session's workspace `w1`: the record still names the pane it left (no watcher told it). */
async function movedLaunch(): Promise<Rig> {
	const repo = mkdtempSync(join(tmpdir(), "herdr-close-moved-"));
	tmpDirs.push(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, ...GIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", "base");
	const path = join(repo, "wk");
	const fake = await startFakeHerdr({ worktreesOnDisk: true });
	const client = createClient({ env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" } });
	const created = await client.createWorktree({ cwd: repo, path, branch: "wk", label: "wk" });
	const ws = created.workspaceId;
	await client.startAgent({ name: "wk", kind: "pi", paneId: created.paneId, args: [], timeoutMs: 3000 });
	const now = fake.movePane(created.paneId, "w1");
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: repo, createdAt: 0 });
	rec.targetId = ws;
	rec.workspaceId = ws;
	rec.paneId = created.paneId;
	rec.tabId = created.tabId;
	return {
		fake,
		client,
		ws,
		path,
		now,
		rec,
		close: () => closeTargets({ client, owned: new OwnedRegistry(), launches, env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, git: { run: gitRunner } }, { targets: ["wk"] }),
		settle: (status) => {
			const snap: SessionSnapshot = fake.snapshot();
			const mark = (p: PaneInfo): PaneInfo => (p.pane_id === now ? { ...p, agent_status: status } : p);
			const settled = { ...snap, agents: snap.agents.map(mark), panes: snap.panes.map(mark) };
			fake.setSnapshot(settled);
		},
		asked: (method) => fake.requests.filter((q) => q.method === method).map((q) => q.params),
	};
}

const removed = (ws: string): string => `worktree wk removed (branch wk deleted); wk closed (workspace ${ws} · wk)`;

describe("NUT-241: herdr_close of a worktree launch moved out of its workspace", () => {
	it("a done agent in another workspace → its pane closes first, then the workspace and the checkout; the reply says so in that order", async () => {
		const r = await movedLaunch();
		try {
			r.settle("done");
			expect(await r.close()).toBe(`pane ${r.now} closed in w1; ${removed(r.ws)}`);
			expect(r.asked("pane.close")).toEqual([{ pane_id: r.now }]);
			expect(r.asked("worktree.remove")).toEqual([{ workspace_id: r.ws }]);
			expect(r.asked("workspace.close")).toEqual([]);
			// On the wire too: the pane before the worktree, nothing else.
			expect(r.fake.requests.map((q) => q.method).filter((m) => m === "pane.close" || m === "worktree.remove" || m === "workspace.close")).toEqual(["pane.close", "worktree.remove"]);
			const after = await r.client.snapshot();
			expect(after.panes.map((p) => p.pane_id)).not.toContain(r.now);
			expect(after.workspaces.map((w) => w.workspace_id)).not.toContain(r.ws);
			expect(existsSync(r.path)).toBe(false);
		} finally {
			await r.fake.close();
		}
	});

	it("idle behaves as done", async () => {
		const r = await movedLaunch();
		try {
			r.settle("idle");
			expect(await r.close()).toBe(`pane ${r.now} closed in w1; ${removed(r.ws)}`);
			expect(r.asked("pane.close")).toEqual([{ pane_id: r.now }]);
			expect(r.asked("worktree.remove")).toEqual([{ workspace_id: r.ws }]);
		} finally {
			await r.fake.close();
		}
	});

	it("a working agent → refused by name, state and workspace; no pane close, no workspace close, no removal", async () => {
		const r = await movedLaunch();
		try {
			r.settle("working");
			expect(await r.close()).toBe(`wk NOT closed — wk is working in ${r.now} (workspace w1), outside the worktree's workspace, and only an idle or done agent's pane closes there; nothing was closed: the worktree, its workspace and its branch are still this session's; when it settles (idle or done), herdr_close wk again`);
			expect(r.asked("pane.close")).toEqual([]);
			expect(r.asked("worktree.remove")).toEqual([]);
			expect(r.asked("workspace.close")).toEqual([]);
			const after = await r.client.snapshot();
			expect(after.agents.map((a) => a.name)).toContain("wk");
			expect(after.workspaces.map((w) => w.workspace_id)).toContain(r.ws);
		} finally {
			await r.fake.close();
		}
	});

	it("the pane closed and then `worktree.remove` failing → the line keeps the pane prefix, the record is live again and a retry finishes the close", async () => {
		const r = await movedLaunch();
		try {
			r.settle("done");
			r.fake.failOnce("worktree.remove", { code: "internal_error", message: "boom" });
			expect(await r.close()).toBe(`pane ${r.now} closed in w1 — wk NOT closed — herdr worktree.remove: internal_error — boom; it is still this session's; if it persists: by hand: herdr worktree remove --force --workspace ${r.ws} and git branch -d wk`);
			expect(r.rec.status).toBe("live");
			expect(existsSync(r.path)).toBe(true);
			// The retry: the pane is gone already, nothing is asked of it twice.
			expect(await r.close()).toBe(removed(r.ws));
			expect(r.asked("pane.close")).toEqual([{ pane_id: r.now }]);
			expect(r.asked("worktree.remove")).toHaveLength(2);
			expect(r.rec.status).toBe("closed");
			expect(existsSync(r.path)).toBe(false);
		} finally {
			await r.fake.close();
		}
	});

	it("an unclean checkout with a moved working agent → the D7 refusal («worktree kept»), not the pane's; nothing is asked of pane.close", async () => {
		const r = await movedLaunch();
		try {
			r.settle("working");
			writeFileSync(join(r.path, "scratch.txt"), "uncommitted\n");
			expect(await r.close()).toMatch(/^wk NOT closed — worktree kept: the checkout has uncommitted changes \(1 entry in /);
			expect(r.asked("pane.close")).toEqual([]);
			expect(r.asked("worktree.remove")).toEqual([]);
			expect((await r.client.snapshot()).agents.map((a) => a.name)).toContain("wk");
			expect(r.rec.status).toBe("live");
		} finally {
			await r.fake.close();
		}
	});

	it("the moved pane already gone (closed by hand) → the close goes on: workspace and checkout as today, no refusal", async () => {
		const r = await movedLaunch();
		try {
			r.fake.removePane(r.now);
			expect(await r.close()).toBe(removed(r.ws));
			expect(r.asked("pane.close")).toEqual([]);
			expect(r.asked("worktree.remove")).toEqual([{ workspace_id: r.ws }]);
			expect((await r.client.snapshot()).workspaces.map((w) => w.workspace_id)).not.toContain(r.ws);
		} finally {
			await r.fake.close();
		}
	});
});
