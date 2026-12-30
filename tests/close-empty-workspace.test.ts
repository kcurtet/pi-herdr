// NUT-151 (D2): at cleanup the workspace herdr opened for the REPOSITORY is closed only if nothing lives in it — no
// agent, only bare panes (judged on the snapshot); one with an agent, something running or a pane of unknown shape
// stays and the line says why, a refused snapshot keeps it, a failed `workspace.close` is a note, never a failure of
// the close. The worktree's own workspace is never the target. The rollback's pair lives in launch.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrMethodError } from "../src/errors.ts";
import { gitRunner } from "../src/git.ts";
import { closeTargets, closeWorktree, type CloseDeps } from "../src/intents/close.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };
const tmpDirs: string[] = [];
const gitReal = { run: gitRunner };
let fake: FakeHerdr | undefined;

afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const dir of tmpDirs.splice(0)) spawnSync("rm", ["-rf", dir]);
});

/** A repository on `main` with one commit and a branch `wk` at `main` (merged, so `branch -d` takes it). */
function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-repo-ws-"));
	tmpDirs.push(dir);
	const run = (...args: string[]) => {
		const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
	};
	run("init", "-q", "-b", "main");
	run("commit", "-q", "--allow-empty", "-m", "base");
	run("branch", "wk");
	return dir;
}

/** Everything on the real client over the fake; `worktree.remove` goes through without closing anything unless `remove` says otherwise. */
function herdr(server: FakeHerdr, path: string, remove?: CloseDeps["client"]["removeWorktree"]): { client: CloseDeps["client"]; c: HerdrClient } {
	const c = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
	const client: CloseDeps["client"] = {
		closeTab: (id) => c.closeTab(id),
		closePane: (id) => c.closePane(id),
		closeWorkspace: (id) => c.closeWorkspace(id),
		removeWorktree: remove ?? (async (workspaceId) => ({ workspaceId, path, forced: false })),
		snapshot: () => c.snapshot(),
	};
	return { client, c };
}

/** A launched worktree (`wk` at `path`, its workspace `wtWs`) whose record knows the repo workspace `repoWorkspaceId` when given. */
function launched(path: string, repoWorkspaceId: string | undefined, wtWs = "w9"): { launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]> } {
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: repo(), createdAt: 0 });
	rec.targetId = wtWs;
	rec.workspaceId = wtWs;
	if (repoWorkspaceId !== undefined) rec.repoWorkspaceId = repoWorkspaceId;
	return { launches, rec };
}

const TAIL = "; wk closed (workspace w9 · wk)";
const closed = (server: FakeHerdr): string[] => server.requests.filter((q) => q.method === "workspace.close").map((q) => String(q.params.workspace_id));
const asked = (server: FakeHerdr, method: string): number => server.requests.filter((q) => q.method === method).length;
/** The name of branch `wk` when it exists (the empty string otherwise). */
const branchExists = (dir: string): string => spawnSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/wk"], { cwd: dir, encoding: "utf8" }).stdout.trim();

/** The fake's snapshot with one more bare workspace labelled like `name` (what `worktree.create` opens for a repo). */
async function repoWorkspaceIn(server: FakeHerdr, name = "repo"): Promise<string> {
	const { c } = herdr(server, "/nowhere/wk");
	return (await c.createWorkspace({ cwd: "/nowhere/repo", label: name })).workspaceId;
}

describe("herdr_close of a worktree launch: the repo workspace closes only if nothing lives in it (D2, NUT-151)", () => {
	it("only its bare pane → closed after the worktree, and the line says so", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) closed${TAIL}`);
		expect(closed(fake)).toEqual([repoWs]);
		expect((await client.snapshot()).workspaces.some((w) => w.workspace_id === repoWs)).toBe(false);
		expect(rec.status).toBe("closed");
	});

	it("the worktree's workspace is already gone (herdr answers workspace_not_found) → the repo workspace is still judged and closed, and that line says so too", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path, async () => {
			throw new HerdrMethodError("worktree.remove", "workspace_not_found", "workspace w9 not found");
		});
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`workspace w9 no longer existed (the checkout may remain: git worktree remove --force ${path}); branch wk deleted; workspace ${repoWs} (the repo's) closed${TAIL}`);
		expect(closed(fake)).toEqual([repoWs]);
		expect(rec.status).toBe("closed");
	});

	it("an agent lives there → it stays, the line names it, nothing is closed", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		await c.startAgent({ name: "someone", kind: "pi", paneId: `${repoWs}:p1`, args: [], timeoutMs: 3000 });
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) kept — someone (${repoWs}:p1, pi, idle) lives there${TAIL}`);
		expect(closed(fake)).toEqual([]);
		expect(rec.status).toBe("closed");
	});

	it("a pane that is not bare (an idle shell after its agent, or something running) → it stays, said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		const snap = await c.snapshot();
		// The live server's "not bare" shapes: `working` is something running; `idle` without an agent kind is a pane that waits for one.
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, panes: snap.panes.map((p) => (p.workspace_id === repoWs ? { ...p, agent_status: "working" } : p)) } } }));
		const { launches, rec } = launched(path, repoWs);
		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) kept — a pane with something running (${repoWs}:p1)${TAIL}`);
		expect(closed(fake)).toEqual([]);

		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, panes: snap.panes.map((p) => (p.workspace_id === repoWs ? { ...p, agent_status: "idle" } : p)) } } }));
		const again = launched(path, repoWs);
		expect(await closeWorktree({ deps: { client, git: gitReal }, launches: again.launches, rec: again.rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) kept — a pane that waits for or has lost its agent (${repoWs}:p1, idle)${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("a pane of unknown shape (a field missing) → it stays, said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		const snap = await c.snapshot();
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, panes: [{ pane_id: `${repoWs}:p1`, workspace_id: repoWs, tab_id: `${repoWs}:t1` }] } } }));
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) kept — a pane of no known shape (${repoWs}:p1)${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("the snapshot is refused (NUT-212: the close reads it first, for who lives beside the launch) → nothing goes, the record stays live for a retry; the retry goes through and judges the repo workspace", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);
		fake.failOnce("session.snapshot", { code: "internal_error", message: "boom" });

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe("wk NOT closed — herdr session.snapshot: internal_error — boom; it is still this session's: retry");
		expect(closed(fake)).toEqual([]);
		expect(asked(fake, "worktree.remove")).toBe(0);
		expect(rec.status).toBe("live");

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) closed${TAIL}`);
		expect(asked(fake, "session.snapshot")).toBe(2);
		expect(rec.status).toBe("closed");
	});

	it("the snapshot no longer lists it (closed by hand) → nothing to decide, nothing said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, "w404");

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted)${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("`workspace.close` fails → a note in the line, never a failure of the close: the record ends all the same", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) NOT closed — herdr workspace.close: internal_error — boom${TAIL}`);
		expect(rec.status).toBe("closed");
	});

	it("the worktree's own workspace is never the target: no repo workspace on the record (herdr knew the repo) → the removal takes its workspace down like the live server, the bare workspace that happens to exist stays, nothing else is asked", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const bare = await repoWorkspaceIn(fake); // a bare workspace exists — and is not the record's
		const { client, c } = herdr(fake, path);
		const wtWs = (await c.createWorkspace({ cwd: path, label: "wk" })).workspaceId; // the worktree's own, real in the fake
		const removals: string[] = [];
		const liveLike = herdr(fake, path, async (workspaceId) => {
			removals.push(workspaceId);
			await c.closeWorkspace(workspaceId); // what the live server does with it
			return { workspaceId, path, forced: false };
		});
		const { launches, rec } = launched(path, undefined, wtWs);

		expect(await closeWorktree({ deps: { client: liveLike.client, git: gitReal }, launches, rec })).toBe(`worktree wk removed (branch wk deleted); wk closed (workspace ${wtWs} · wk)`);
		expect(removals).toEqual([wtWs]);
		expect(asked(fake, "session.snapshot")).toBe(1); // NUT-212: who lives beside the launch — once, before the removal
		expect(closed(fake).filter((id) => id !== wtWs)).toEqual([]); // the one close is the removal's own
		expect((await c.snapshot()).workspaces.map((w) => w.workspace_id)).toContain(bare);
		expect((await c.snapshot()).workspaces.map((w) => w.workspace_id)).not.toContain(wtWs);
	});

	// NUT-177 (#69 through a worktree): the record a malformed `worktree.create` leaves WITHOUT any id is unlocated — but it carries its
	// branch. Closed by name, the worktree's workspace is the one the snapshot found by its label: the removal goes by THAT id.
	it("an unlocated record that carries its branch (#69) → closed by name: worktree.remove without force by the id the snapshot found, the branch deleted, the repository's workspace closed when bare; the record ends", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const main = repo();
		const { c } = herdr(fake, path);
		// What herdr has: the worktree's own workspace under the agent's label, and the repository's, bare.
		const wtWs = (await c.createWorktree({ cwd: main, branch: "wk", path, label: "wk" })).workspaceId;
		expect(branchExists(main)).toBe("wk");
		// The record the malformed-create undo leaves: live, no location, with its branch (and the repository's workspace, as a located one would).
		const launches = new LaunchRegistry();
		const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: main, createdAt: 0 });
		launches.markUnlocated(rec, "herdr worktree.create — malformed reply (esperado worktree_created.workspace + tab + root_pane + worktree): {}");
		rec.repoWorkspaceId = repoWs;
		expect(rec.workspaceId).toBe(""); // the record itself cannot say where the worktree is

		expect(await closeTargets({ client: c, owned: new OwnedRegistry(), launches, env: IN_HERDR, git: gitReal }, { targets: ["wk"] })).toBe(`worktree wk removed (branch wk deleted); workspace ${repoWs} (the repo's) closed; wk closed (workspace ${wtWs} · wk)`);
		// The removal went by the id the snapshot found, never by the record's (empty) one, and without force.
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: wtWs }]);
		expect(closed(fake)).toEqual([repoWs]);
		expect((await c.snapshot()).workspaces.map((w) => w.workspace_id)).not.toContain(wtWs);
		expect(branchExists(main)).toBe("");
		expect(rec.status).toBe("closed");
		expect(launches.live()).toEqual([]);
	});
});
