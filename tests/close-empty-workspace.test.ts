// NUT-151 (D2): at cleanup the workspace herdr opened for the REPOSITORY is closed only if nothing lives in it — no
// agent, only bare panes; one with an agent, something running or a pane of unknown shape stays and the line says why,
// a refused `workspace.get` / snapshot keeps it, a failed `workspace.close` is a note, never a failure of the close.
// The worktree's own workspace is never the target. The rollback's pair lives in launch.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { gitRunner } from "../src/git.ts";
import { closeWorktree, type CloseDeps } from "../src/intents/close.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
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

/** The worktree's removal goes through without closing anything; everything else is the real client on the fake. */
function herdr(server: FakeHerdr, path: string): { client: CloseDeps["client"]; c: HerdrClient } {
	const c = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
	const client: CloseDeps["client"] = {
		closeTab: (id) => c.closeTab(id),
		closePane: (id) => c.closePane(id),
		closeWorkspace: (id) => c.closeWorkspace(id),
		removeWorktree: async (workspaceId) => ({ workspaceId, path, forced: false }),
		getWorkspace: (id) => c.getWorkspace(id),
		snapshot: () => c.snapshot(),
	};
	return { client, c };
}

/** A launched worktree (`wk` at `path`) whose record knows the repo workspace `repoWorkspaceId`; its own workspace is `w9` (never a target). */
function launched(path: string, repoWorkspaceId: string | undefined): { launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]> } {
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: repo(), createdAt: 0 });
	rec.targetId = "w9";
	rec.workspaceId = "w9";
	if (repoWorkspaceId !== undefined) rec.repoWorkspaceId = repoWorkspaceId;
	return { launches, rec };
}

const TAIL = "; wk cerrado (workspace w9 · wk)";
const closed = (server: FakeHerdr): string[] => server.requests.filter((q) => q.method === "workspace.close").map((q) => String(q.params.workspace_id));
const asked = (server: FakeHerdr, method: string): number => server.requests.filter((q) => q.method === method).length;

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

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) cerrada${TAIL}`);
		expect(closed(fake)).toEqual([repoWs]);
		expect((await client.snapshot()).workspaces.some((w) => w.workspace_id === repoWs)).toBe(false);
		expect(rec.status).toBe("closed");
	});

	it("an agent lives there → it stays, the line names it, nothing is closed", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		await c.startAgent({ name: "someone", kind: "pi", paneId: `${repoWs}:p1`, args: [], timeoutMs: 3000 });
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) conservada — vive someone (${repoWs}:p1, pi, idle)${TAIL}`);
		expect(closed(fake)).toEqual([]);
		expect(rec.status).toBe("closed");
	});

	it("something runs in a bare pane → it stays, said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		const snap = await c.snapshot();
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, panes: snap.panes.map((p) => (p.workspace_id === repoWs ? { ...p, agent_status: "working" } : p)) } } }));
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) conservada — un panel con algo en marcha (${repoWs}:p1)${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("a pane of unknown shape → it stays, said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client, c } = herdr(fake, path);
		const snap = await c.snapshot();
		fake.on("session.snapshot", () => ({ result: { type: "session_snapshot", snapshot: { ...snap, panes: [{ pane_id: `${repoWs}:p1`, workspace_id: repoWs, tab_id: `${repoWs}:t1` }] } } }));
		const { launches, rec } = launched(path, repoWs);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) conservada — un panel sin forma conocida (${repoWs}:p1)${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("the snapshot is refused → the workspace stays, the line says why, nothing is closed", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);
		fake.failOnce("session.snapshot", { code: "internal_error", message: "boom" });

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) conservada — herdr session.snapshot: internal_error — boom${TAIL}`);
		expect(closed(fake)).toEqual([]);
		expect(rec.status).toBe("closed");
	});

	it("`workspace.get` says gone (the live server's normal answer) → nothing to decide, nothing said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, "w404");

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada)${TAIL}`);
		expect(asked(fake, "session.snapshot")).toBe(0);
		expect(closed(fake)).toEqual([]);
	});

	it("`workspace.get` refused for another reason → the workspace stays, said", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);
		fake.failOnce("workspace.get", { code: "internal_error", message: "boom" });

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) conservada — herdr workspace.get: internal_error — boom${TAIL}`);
		expect(closed(fake)).toEqual([]);
	});

	it("`workspace.close` fails → a note in the line, never a failure of the close: the record ends all the same", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		const repoWs = await repoWorkspaceIn(fake);
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, repoWs);
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace ${repoWs} (la del repo) NO cerrada — herdr workspace.close: internal_error — boom${TAIL}`);
		expect(rec.status).toBe("closed");
	});

	it("no repo workspace on the record (herdr knew the repo) → nothing is asked of herdr beyond the removal; the worktree's own workspace is never the target", async () => {
		fake = await startFakeHerdr();
		const path = "/nowhere/wk";
		await repoWorkspaceIn(fake); // a bare workspace exists — and is not the record's: it stays
		const { client } = herdr(fake, path);
		const { launches, rec } = launched(path, undefined);

		expect(await closeWorktree({ deps: { client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada)${TAIL}`);
		expect(asked(fake, "workspace.get")).toBe(0);
		expect(asked(fake, "session.snapshot")).toBe(0);
		expect(closed(fake)).toEqual([]);
	});
});

describe("the client's `workspace.get` (NUT-151)", () => {
	it("answers {id, tabCount} from `workspace_info.workspace`, keeps herdr's `workspace_not_found`, and names a malformed reply", async () => {
		fake = await startFakeHerdr();
		const { c } = herdr(fake, "/nowhere/wk");
		expect(await c.getWorkspace("w1")).toEqual({ id: "w1", tabCount: 1 });
		await expect(c.getWorkspace("w404")).rejects.toThrow(/^herdr-tools: herdr workspace\.get: workspace_not_found — workspace w404 not found$/);
		fake.on("workspace.get", () => ({ result: { type: "workspace_info", workspace: { workspace_id: "w1" } } }));
		await expect(c.getWorkspace("w1")).rejects.toThrow(/respuesta malformada \(esperado workspace_info\.workspace\.tab_count\)/);
	});
});
