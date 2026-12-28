// NUT-151 (D2): after a worktree launch's cleanup the workspace herdr opened for it is closed only while it is
// still empty — one with tabs stays and the line says how many; a refused `workspace.get` keeps it, said; a failed
// `workspace.close` is a note, never a failure of the close. The rollback's pair lives in launch.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitRunner } from "../src/git.ts";
import { HerdrMethodError } from "../src/errors.ts";
import { closeWorktree, type CloseDeps } from "../src/intents/close.ts";
import { LaunchRegistry } from "../src/session/launches.ts";

const tmpDirs: string[] = [];
const gitReal = { run: gitRunner };

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) spawnSync("rm", ["-rf", dir]);
});

/** A repository on `main` with one commit and a branch `wk` at `main` (merged, so `branch -d` takes it). */
function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-empty-ws-"));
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

/** A herdr whose `worktree.remove` goes through (the workspace stays, as on a herdr that keeps it) and whose `workspace.get` answers as given. */
function herdrAnswering(tabCount: number | HerdrMethodError, closeWorkspace: CloseDeps["client"]["closeWorkspace"] = async () => {}): {
	client: CloseDeps["client"];
	closed: string[];
} {
	const never = async (): Promise<never> => {
		throw new Error("not asked");
	};
	const closed: string[] = [];
	return {
		closed,
		client: {
			closeTab: never,
			closePane: never,
			closeWorkspace: async (id) => {
				closed.push(id);
				await closeWorkspace(id);
			},
			getWorkspace: async (workspaceId) => {
				if (tabCount instanceof HerdrMethodError) throw tabCount;
				return { id: workspaceId, tabCount };
			},
			removeWorktree: async (workspaceId) => ({ workspaceId, path: "/nowhere/wk", forced: false }),
		},
	};
}

function launched(): { launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]> } {
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: "/nowhere/wk", branch: "wk", base: "main", mainCheckout: repo(), createdAt: 0 });
	rec.targetId = "w9";
	rec.workspaceId = "w9";
	return { launches, rec };
}

const TAIL = "; wk cerrado (workspace w9 · wk)";

describe("herdr_close of a worktree launch: the empty workspace rule (D2, NUT-151)", () => {
	it("the workspace is still empty → it is closed after the worktree, and the line says so", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(0);

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace w9 vacía cerrada${TAIL}`);
		expect(herdr.closed).toEqual(["w9"]);
		expect(rec.status).toBe("closed");
	});

	it("the workspace has tabs → it stays, the line names the count, nothing is closed", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(2);

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace w9 conservada — 2 tabs${TAIL}`);
		expect(herdr.closed).toEqual([]);
		expect(rec.status).toBe("closed");
	});

	it("one tab reads as one tab", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(1);

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toMatch(/; workspace w9 conservada — 1 tab;/);
		expect(herdr.closed).toEqual([]);
	});

	it("`workspace.get` refused for another reason than gone → the workspace stays and the line says why", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(new HerdrMethodError("workspace.get", "internal_error", "boom"));

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace w9 conservada — herdr workspace.get: internal_error — boom${TAIL}`);
		expect(herdr.closed).toEqual([]);
		expect(rec.status).toBe("closed");
	});

	it("`workspace.get` says the workspace is gone (the live server closes it with the worktree) → nothing to decide, nothing said", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(new HerdrMethodError("workspace.get", "workspace_not_found", "workspace w9 not found"));

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada)${TAIL}`);
		expect(herdr.closed).toEqual([]);
	});

	it("`workspace.close` fails → a note in the line, never a failure of the close: the record ends all the same", async () => {
		const { launches, rec } = launched();
		const herdr = herdrAnswering(0, async () => {
			throw new HerdrMethodError("workspace.close", "internal_error", "boom");
		});

		expect(await closeWorktree({ deps: { client: herdr.client, git: gitReal }, launches, rec })).toBe(`worktree wk eliminado (rama wk eliminada); workspace w9 vacía NO cerrada — herdr workspace.close: internal_error — boom${TAIL}`);
		expect(rec.status).toBe("closed");
	});
});
