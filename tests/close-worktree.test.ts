// #94 (spec D7 at close): a worktree launch is closed by `herdr_close` — the checkout goes only when it is
// clean and its branch is in its base; otherwise it stays, with the reason, and the record stays live.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitRunner } from "../src/git.ts";
import { HerdrMethodError } from "../src/errors.ts";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import type { AgentInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { closeLaunch, closeWorktree, type CloseDeps } from "../src/intents/close.ts";
import type { Git } from "../src/intents/worktree.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

const tmpDirs: string[] = [];
const GIT_IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@t"];
const git = (cwd: string, ...args: string[]): string => {
	const done = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
	return done.stdout.trim();
};
const commit = (cwd: string, message: string): void => void git(cwd, ...GIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", message);
const gitReal: Git = { run: gitRunner };
/** The name of branch `wk` when it exists (the empty string otherwise). */
const branchExists = (repo: string): string => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/wk");

/** A repository on `main` with one commit, and a linked worktree on branch `wk` at `main`. */
function repoWithWorktree(): { repo: string; path: string } {
	const repo = mkdtempSync(join(tmpdir(), "herdr-close-repo-"));
	tmpDirs.push(repo);
	git(repo, "init", "-q", "-b", "main");
	commit(repo, "base");
	const path = join(repo, "wk");
	git(repo, "worktree", "add", "-q", "-b", "wk", path, "main");
	tmpDirs.push(path);
	return { repo, path };
}

/** The snapshot with only the worktree's workspace `w9` in it, its first pane (beta, `w9:p1`) the launch's own: nothing beside it (NUT-212: the close reads the snapshot first). The sample has no `w9`: its second workspace (`w2`, beta's) is read under that id — ids and the label go together. */
function aloneIn(): SessionSnapshot {
	// The sample's `w2` under the worktree's id: every `w2…` id of a workspace, tab, pane or agent becomes `w9…`.
	const asW9 = <T>(p: T): T => JSON.parse(JSON.stringify(p).replaceAll("w2:", "w9:").replaceAll('"workspace_id":"w2"', '"workspace_id":"w9"')) as T;
	const one = (p: { workspace_id: string }) => p.workspace_id === "w9";
	const s = asW9(sampleSnapshot());
	return {
		...s,
		workspaces: s.workspaces.filter(one),
		tabs: s.tabs.filter(one),
		panes: s.panes.filter((p) => p.pane_id === "w9:p1"),
		agents: s.agents.filter((a) => a.pane_id === "w9:p1"),
	};
}

/** A herdr that answers `worktree.remove` with the given behaviour (the topology closers are never asked for a worktree launch) and `snapshot` with the launch alone in its workspace (no repo workspace on these records). */
function herdrWith(removeWorktree: CloseDeps["client"]["removeWorktree"]): CloseDeps["client"] {
	const never = async (): Promise<never> => {
		throw new Error("not asked");
	};
	return { closeTab: never, closePane: never, closeWorkspace: never, removeWorktree, snapshot: async () => aloneIn() };
}

/** `worktree.remove` runs the real `git worktree remove`, like the live server (it refuses a dirty checkout). */
function herdrRemovingForReal(repo: string, path: string): CloseDeps["client"] {
	return herdrWith(async (workspaceId) => {
		const done = spawnSync("git", ["worktree", "remove", path], { cwd: repo, encoding: "utf8" });
		if (done.status !== 0) throw new HerdrMethodError("worktree.remove", "dirty_worktree_requires_force", done.stderr.trim());
		return { workspaceId, path, forced: false };
	});
}

const gone = (): CloseDeps["client"] =>
	herdrWith(async () => {
		throw new HerdrMethodError("worktree.remove", "workspace_not_found", "no such workspace");
	});

/** The record `herdr_launch` leaves for the worktree `path` once herdr answered (workspace `w9`). */
function launched(path: string, ws = "w9"): { launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]> } {
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: dirname(path), createdAt: 0 });
	rec.targetId = ws;
	rec.workspaceId = ws;
	rec.paneId = `${ws}:p1`;
	return { launches, rec };
}

const KEPT_UNMERGED = "wk NOT closed — worktree kept: branch wk has commits unmerged into main; its workspace stays open (workspace w9 · wk) and is still this session's; when you have reviewed it: by hand: herdr worktree remove --force --workspace w9 and git branch -d wk";

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) spawnSync("rm", ["-rf", dir]);
});

describe("herdr_close of a worktree launch: the D7 rule (#94)", () => {
	it("clean checkout and the branch in its base → the worktree is removed and the branch deleted; the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: herdrRemovingForReal(repo, path), git: gitReal }, launches, rec })).toBe("worktree wk removed (branch wk deleted); wk closed (workspace w9 · wk)");
		expect(existsSync(path)).toBe(false);
		expect(branchExists(repo)).toBe("");
		expect(rec.status).toBe("closed");
	});

	it("a branch with commits of its own → the worktree stays with the reason; the record stays live for a later herdr_close", async () => {
		const { repo, path } = repoWithWorktree();
		writeFileSync(join(path, "own.txt"), "work in progress\n");
		git(path, "add", "own.txt");
		commit(path, "own");
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: herdrRemovingForReal(repo, path), git: gitReal }, launches, rec })).toBe(KEPT_UNMERGED);
		expect(existsSync(path)).toBe(true);
		expect(rec.status).toBe("live");
	});

	it("an uncommitted change in the checkout → the worktree stays with the reason, even when the branch is merged", async () => {
		const { repo, path } = repoWithWorktree();
		writeFileSync(join(path, "scratch.txt"), "uncommitted\n");
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: herdrRemovingForReal(repo, path), git: gitReal }, launches, rec })).toBe(
			`wk NOT closed — worktree kept: the checkout has uncommitted changes (1 entry in ${path}); its workspace stays open (workspace w9 · wk) and is still this session's; when you have reviewed it: by hand: herdr worktree remove --force --workspace w9 and git branch -d wk`,
		);
		expect(existsSync(path)).toBe(true);
		expect(rec.status).toBe("live");
	});

	it("the workspace no longer exists while the checkout is still there → removed by its path once, the branch deleted once, the record ends (NUT-243)", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		const runs: string[][] = [];
		const counting: Git = { run: async (args, opts) => {
			runs.push(args);
			return gitReal.run(args, opts);
		} };

		expect(await closeWorktree({ deps: { client: gone(), git: counting }, launches, rec })).toBe("worktree wk removed by its path (branch wk deleted); wk closed (workspace w9 · wk)");
		expect(existsSync(path)).toBe(false);
		expect(branchExists(repo)).toBe("");
		expect(rec.status).toBe("closed");
		expect(runs.filter((a) => a[0] === "worktree" && a[1] === "remove")).toEqual([["worktree", "remove", path]]);
		expect(runs.filter((a) => a[0] === "branch" && a[1] === "-d")).toEqual([["branch", "-d", "wk"]]);
	});

	it("the workspace no longer exists and the checkout is dirty → kept, no removal, the reason (NUT-243)", async () => {
		const { repo, path } = repoWithWorktree();
		writeFileSync(join(path, "scratch.txt"), "uncommitted\n");
		const { launches, rec } = launched(path);
		const runs: string[][] = [];
		const counting: Git = { run: async (args, opts) => {
			runs.push(args);
			return gitReal.run(args, opts);
		} };

		expect(await closeWorktree({ deps: { client: gone(), git: counting }, launches, rec })).toBe(
			`wk NOT closed — worktree kept: the checkout has uncommitted changes (1 entry in ${path}); its workspace stays open (workspace w9 · wk) and is still this session's; when you have reviewed it: by hand: herdr worktree remove --force --workspace w9 and git branch -d wk`,
		);
		expect(existsSync(path)).toBe(true);
		expect(rec.status).toBe("live");
		expect(runs.some((a) => a[0] === "worktree")).toBe(false);
	});

	it("the workspace no longer exists and git refuses the removal by path → the worktree and the branch stay, the record stays live, the two commands are named (NUT-243)", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		const refusing: Git = { run: async (args, opts) => (args[0] === "worktree" ? { code: 1, stdout: "", stderr: "fatal: cannot be reached\n" } : gitReal.run(args, opts)) };

		expect(await closeWorktree({ deps: { client: gone(), git: refusing }, launches, rec })).toBe(
			`wk NOT closed — worktree kept: workspace w9 no longer exists and git refused the removal: fatal: cannot be reached; it is still this session's; when you have reviewed it: by hand: git worktree remove --force ${path} and git branch -d wk`,
		);
		expect(existsSync(path)).toBe(true);
		expect(branchExists(repo)).toBe("wk");
		expect(rec.status).toBe("live");
	});

	// NUT-244: the workspace is gone too (`worktree.remove` says so, the snapshot agrees) — the remedy is the path form, never `herdr worktree remove`.
	it("the workspace no longer exists and the checkout is dirty → the refusal names the remedy that exists (NUT-244)", async () => {
		const { repo, path } = repoWithWorktree();
		writeFileSync(join(path, "scratch.txt"), "uncommitted\n");
		const { launches, rec } = launched(path);
		// `worktree.remove` says the workspace is gone and the snapshot agrees: nothing of `w9` is in herdr any more.
		const dropped: CloseDeps["client"] = { ...gone(), snapshot: async () => ({ ...(await aloneIn()), workspaces: [] }) };

		expect(await closeWorktree({ deps: { client: dropped, git: gitReal }, launches, rec })).toBe(
			`wk NOT closed — worktree kept: the checkout has uncommitted changes (1 entry in ${path}); its workspace w9 is gone and the checkout is still this session's; when you have reviewed it: by hand: git worktree remove --force ${path} and git branch -d wk`,
		);
		expect(rec.status).toBe("live");
	});

	it("the workspace no longer exists, the checkout gone already → nothing is removed, the branch is deleted, the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		git(repo, "worktree", "remove", path);
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: gone(), git: gitReal }, launches, rec })).toBe(`workspace w9 no longer existed and the checkout is gone already; branch wk deleted; wk closed (workspace w9 · wk)`);
		expect(branchExists(repo)).toBe("");
		expect(rec.status).toBe("closed");
	});

	it("checkout and workspace both gone already → nothing is judged, the branch is deleted, the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		git(repo, "worktree", "remove", "--force", path);
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: gone(), git: gitReal }, launches, rec })).toBe(`workspace w9 no longer existed and the checkout is gone already; branch wk deleted; wk closed (workspace w9 · wk)`);
		expect(branchExists(repo)).toBe("");
		expect(rec.status).toBe("closed");
	});

	it("herdr refuses the removal for another reason → nothing else is undone, the record stays live, the remedy is named", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		const client = herdrWith(async () => {
			throw new HerdrMethodError("worktree.remove", "agent_running", "an agent still runs there");
		});

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(
			"wk NOT closed — herdr worktree.remove: agent_running — an agent still runs there; it is still this session's; if it persists: by hand: herdr worktree remove --force --workspace w9 and git branch -d wk",
		);
		expect(existsSync(path)).toBe(true);
		expect(branchExists(repo)).toBe("wk");
		expect(rec.status).toBe("live");
	});
});

/** Lets the close's awaits run (git runs for real here) until `reached` is true — bounded at 5 s; `flush(() => true)` is one turn of the event loop. */
const flush = async (reached: () => boolean): Promise<void> => {
	const until = Date.now() + 5_000;
	while (!reached() && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 1));
	expect(reached()).toBe(true);
};

describe("the `closing` status of a close (NUT-204)", () => {
	it("the record is `closing` from the first removal step until markClosed: written as closing while the removal is out, closed after it", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		let release: () => void = () => {};
		const during: string[] = [];
		const client = herdrWith(async (workspaceId) => {
			during.push(rec.status);
			await new Promise<void>((resolve) => (release = resolve));
			return herdrRemovingForReal(repo, path).removeWorktree(workspaceId);
		});
		const closing = closeLaunch({ deps: { client, git: gitReal }, launches, rec });
		await flush(() => during.length > 0);
		expect(during).toEqual(["closing"]);
		expect(rec.status).toBe("closing");
		expect(launches.find("wk")).toBe(rec);
		release();
		expect(await closing).toBe("worktree wk removed (branch wk deleted); wk closed (workspace w9 · wk)");
		expect(rec.status).toBe("closed");
	});

	it("a failed removal leaves the record closable again — `live`, the reason in the line — never stuck in `closing`; a later close goes through", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		let refuse = true;
		const client = herdrWith(async (workspaceId) => {
			if (refuse) throw new HerdrMethodError("worktree.remove", "agent_running", "an agent still runs there");
			return herdrRemovingForReal(repo, path).removeWorktree(workspaceId);
		});
		const args = { deps: { client, git: gitReal }, launches, rec };
		expect(await closeLaunch(args)).toBe("wk NOT closed — herdr worktree.remove: agent_running — an agent still runs there; it is still this session's; if it persists: by hand: herdr worktree remove --force --workspace w9 and git branch -d wk");
		expect(rec.status).toBe("live");
		refuse = false;
		expect(await closeLaunch(args)).toBe("worktree wk removed (branch wk deleted); wk closed (workspace w9 · wk)");
		expect(rec.status).toBe("closed");
	});

	it("a gone record goes back to `gone` when its close is refused", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		launches.markGone(rec);
		const client = herdrWith(async () => {
			throw new HerdrMethodError("worktree.remove", "agent_running", "an agent still runs there");
		});
		await closeLaunch({ deps: { client, git: gitReal }, launches, rec });
		expect(rec.status).toBe("gone");
	});

	it("herdr_close on a record already `closing` is idempotent: it waits for the first close and answers with its result; the removal runs once", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);
		let release: () => void = () => {};
		let removals = 0;
		const client = herdrWith(async (workspaceId) => {
			removals += 1;
			await new Promise<void>((resolve) => (release = resolve));
			return herdrRemovingForReal(repo, path).removeWorktree(workspaceId);
		});
		const args = { deps: { client, git: gitReal }, launches, rec };
		const first = closeLaunch(args);
		await flush(() => removals > 0);
		const second = closeLaunch(args);
		let secondDone = false;
		void second.then(() => (secondDone = true));
		await flush(() => true);
		expect(secondDone).toBe(false);
		release();
		const line = "worktree wk removed (branch wk deleted); wk closed (workspace w9 · wk)";
		expect(await first).toBe(line);
		expect(await second).toBe(line);
		expect(removals).toBe(1);
		expect(rec.status).toBe("closed");
	});
});

// NUT-212: `herdr worktree remove` takes the whole workspace with it, unforced, whatever lives in it (probe 4 of
// `docs/probe-149.md`). NUT-149 spares the agents that joined the worktree through a launch; an agent moved there by
// hand (`herdr_layout`) was not seen, and went with the workspace. Now what lives beside the launch decides: with a
// neighbour, the worktree stays (NUT-238): the checkout is its cwd, whatever its state. The worktree goes only when the
// launch's pane is the last agent in its workspace; a bare pane beside it is not an agent and goes with the workspace.
describe("herdr_close of a worktree launch with a neighbour in its workspace (NUT-212)", () => {
	/** A repository on `main` with one commit, no worktree yet: the fake's `worktree.create` adds it (`worktreesOnDisk`). */
	function repoAlone(): { repo: string; path: string } {
		const repo = mkdtempSync(join(tmpdir(), "herdr-close-repo-"));
		tmpDirs.push(repo);
		git(repo, "init", "-q", "-b", "main");
		commit(repo, "base");
		return { repo, path: join(repo, "wk") };
	}
	function herdrOver(fake: FakeHerdr, path: string): { client: CloseDeps["client"]; c: HerdrClient } {
		const c = createClient({ env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" } });
		return { client: c, c };
	}
	const asked = (fake: FakeHerdr, method: string): unknown[] => fake.requests.filter((q) => q.method === method).map((q) => q.params);

	async function worktreeWithGuest(fake: FakeHerdr, repo: string, path: string): Promise<{ launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]>; ws: string; guest: AgentInfo }> {
		const { c } = herdrOver(fake, path);
		const created = await c.createWorktree({ cwd: repo, path, branch: "wk", label: "wk" });
		const ws = created.workspaceId;
		await c.startAgent({ name: "wk", kind: "pi", paneId: created.paneId, args: [], timeoutMs: 3000 });
		// The guest: launched elsewhere, moved beside the builder — a second pane of the worktree's workspace.
		const beside = await c.createTab({ workspaceId: ws, cwd: path, label: "guest" });
		const guest = await c.startAgent({ name: "guest", kind: "pi", paneId: beside.paneId, args: [], timeoutMs: 3000 });
		const { launches, rec } = launched(path, ws);
		return { launches, rec, ws, guest };
	}

	it("an agent moved beside the launch, idle → the worktree is kept: it is removed only when the launch's pane is the last one there", async () => {
		const { repo, path } = repoAlone();
		const fake = await startFakeHerdr({ worktreesOnDisk: true });
		try {
			const { launches, rec, ws, guest } = await worktreeWithGuest(fake, repo, path);
			const { client } = herdrOver(fake, path);

			expect(await closeLaunch({ deps: { client, git: gitReal }, launches, rec })).toBe(
				`wk NOT closed — worktree kept: guest (${ws}:p2, pi, idle) lives there — the checkout is its cwd; its workspace stays open (workspace ${ws} · wk) and is still this session's; close guest first, then wk again`,
			);
			expect(asked(fake, "worktree.remove")).toEqual([]);
			expect(asked(fake, "pane.close")).toEqual([]);
			expect((await client.snapshot()).agents.map((a) => a.name)).toContain("guest");
			expect(existsSync(path)).toBe(true);
			expect(branchExists(repo)).toBe("wk");
			expect(rec.status).toBe("live");
		} finally {
			await fake.close();
		}
	});

	it("a neighbour that has settled (done) lives there → the worktree is kept, nothing is closed, the record stays live (NUT-238)", async () => {
		const { repo, path } = repoAlone();
		const fake = await startFakeHerdr({ worktreesOnDisk: true });
		try {
			const { launches, rec, ws, guest } = await worktreeWithGuest(fake, repo, path);
			const { client } = herdrOver(fake, path);
			const snap = await client.snapshot();
			const settled = (p: { pane_id: string; agent_status: string }) => (p.pane_id === guest.pane_id ? { ...p, agent_status: "done" } : p);
			fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, agents: snap.agents.map(settled), panes: snap.panes.map(settled) } } }));

			expect(await closeLaunch({ deps: { client, git: gitReal }, launches, rec })).toBe(
				`wk NOT closed — worktree kept: guest (${ws}:p2, pi, done) lives there — the checkout is its cwd; its workspace stays open (workspace ${ws} · wk) and is still this session's; close guest first, then wk again`,
			);
			expect(asked(fake, "worktree.remove")).toEqual([]);
			expect(asked(fake, "pane.close")).toEqual([]);
			expect(existsSync(path)).toBe(true);
			expect(branchExists(repo)).toBe("wk");
			expect(rec.status).toBe("live");
		} finally {
			await fake.close();
		}
	});

	it("a neighbour is working in the checkout → the worktree is kept (the checkout is its cwd), nothing is closed, the record stays live", async () => {
		const { repo, path } = repoAlone();
		const fake = await startFakeHerdr({ worktreesOnDisk: true });
		try {
			const { launches, rec, ws, guest } = await worktreeWithGuest(fake, repo, path);
			const { client } = herdrOver(fake, path);
			const snap = await client.snapshot();
			const working = (p: { pane_id: string; agent_status: string }) => (p.pane_id === guest.pane_id ? { ...p, agent_status: "working" } : p);
			fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, agents: snap.agents.map(working), panes: snap.panes.map(working) } } }));

			expect(await closeLaunch({ deps: { client, git: gitReal }, launches, rec })).toBe(
				`wk NOT closed — worktree kept: guest (${ws}:p2, pi, working) lives there — the checkout is its cwd; its workspace stays open (workspace ${ws} · wk) and is still this session's; close guest first, then wk again`,
			);
			expect(asked(fake, "worktree.remove")).toEqual([]);
			expect(asked(fake, "pane.close")).toEqual([]);
			expect(existsSync(path)).toBe(true);
			expect(branchExists(repo)).toBe("wk");
			expect(rec.status).toBe("live");
		} finally {
			await fake.close();
		}
	});

	it("a bare pane beside the launch (no agent) is not a neighbour: the workspace closes with the checkout, as if nothing were there", async () => {
		const { repo, path } = repoAlone();
		const fake = await startFakeHerdr({ worktreesOnDisk: true });
		try {
			const { c } = herdrOver(fake, path);
			const created = await c.createWorktree({ cwd: repo, path, branch: "wk", label: "wk" });
			const ws = created.workspaceId;
			await c.startAgent({ name: "wk", kind: "pi", paneId: created.paneId, args: [], timeoutMs: 3000 });
			const shell = await c.createTab({ workspaceId: ws, cwd: path, label: "shell" });
			const { launches, rec } = launched(path, ws);

			expect(await closeLaunch({ deps: { client: c, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); wk closed (workspace ${ws} · wk)`);
			expect(asked(fake, "worktree.remove")).toEqual([{ workspace_id: ws }]);
			expect(asked(fake, "pane.close")).toEqual([]);
			expect((await c.snapshot()).panes.map((p) => p.pane_id)).not.toContain(shell.paneId);
			expect(existsSync(path)).toBe(false);
			expect(branchExists(repo)).toBe("");
			expect(rec.status).toBe("closed");
		} finally {
			await fake.close();
		}
	});

	it("nothing beside the launch → as before: `worktree.remove` closes the workspace with it", async () => {
		const { repo, path } = repoAlone();
		const fake = await startFakeHerdr({ worktreesOnDisk: true });
		try {
			const { c } = herdrOver(fake, path);
			const created = await c.createWorktree({ cwd: repo, path, branch: "wk", label: "wk" });
			const ws = created.workspaceId;
			await c.startAgent({ name: "wk", kind: "pi", paneId: created.paneId, args: [], timeoutMs: 3000 });
			const { launches, rec } = launched(path, ws);

			expect(await closeLaunch({ deps: { client: c, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); wk closed (workspace ${ws} · wk)`);
			expect(asked(fake, "worktree.remove")).toEqual([{ workspace_id: ws }]);
			expect(asked(fake, "pane.close")).toEqual([]);
			expect((await c.snapshot()).workspaces.map((w) => w.workspace_id)).not.toContain(ws);
			expect(rec.status).toBe("closed");
		} finally {
			await fake.close();
		}
	});
});
