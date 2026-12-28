// #94 (spec D7 at close): a worktree launch is closed by `herdr_close` — the checkout goes only when it is
// clean and its branch is in its base; otherwise it stays, with the reason, and the record stays live.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitRunner } from "../src/git.ts";
import { HerdrMethodError } from "../src/errors.ts";
import { closeWorktree, type CloseDeps } from "../src/intents/close.ts";
import type { Git } from "../src/intents/worktree.ts";
import { LaunchRegistry } from "../src/session/launches.ts";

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

/** A herdr that only answers `worktree.remove` with the given behaviour (the topology closers are never asked for a worktree launch); `workspace.get` answers like the live server after a removal: gone. */
function herdrWith(removeWorktree: CloseDeps["client"]["removeWorktree"], getWorkspace: CloseDeps["client"]["getWorkspace"] = goneWorkspace): CloseDeps["client"] {
	const never = async (): Promise<never> => {
		throw new Error("not asked");
	};
	return { closeTab: never, closePane: never, closeWorkspace: never, removeWorktree, getWorkspace, snapshot: never };
}

const goneWorkspace: CloseDeps["client"]["getWorkspace"] = async (workspaceId) => {
	throw new HerdrMethodError("workspace.get", "workspace_not_found", `workspace ${workspaceId} not found`);
};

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
function launched(path: string): { launches: LaunchRegistry; rec: ReturnType<LaunchRegistry["add"]> } {
	const launches = new LaunchRegistry();
	const rec = launches.add({ name: "wk", topology: "workspace", cwd: path, branch: "wk", base: "main", mainCheckout: dirname(path), createdAt: 0 });
	rec.targetId = "w9";
	rec.workspaceId = "w9";
	return { launches, rec };
}

const KEPT_UNMERGED = "wk NO cerrado — worktree conservado: la rama wk tiene commits sin fusionar en main; su workspace sigue abierta (workspace w9 · wk) y sigue siendo de esta sesión; cuando lo revises: a mano: herdr worktree remove --force --workspace w9 y git branch -d wk";
const ALREADY_GONE = (path: string) => `workspace w9 ya no existía (el checkout puede seguir: git worktree remove --force ${path}); rama wk eliminada; wk cerrado (workspace w9 · wk)`;

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) spawnSync("rm", ["-rf", dir]);
});

describe("herdr_close of a worktree launch: the D7 rule (#94)", () => {
	it("clean checkout and the branch in its base → the worktree is removed and the branch deleted; the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: herdrRemovingForReal(repo, path), git: gitReal }, launches, rec })).toBe("worktree wk eliminado (rama wk eliminada); wk cerrado (workspace w9 · wk)");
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
			`wk NO cerrado — worktree conservado: el checkout tiene cambios sin commitear (1 entradas en ${path}); su workspace sigue abierta (workspace w9 · wk) y sigue siendo de esta sesión; cuando lo revises: a mano: herdr worktree remove --force --workspace w9 y git branch -d wk`,
		);
		expect(existsSync(path)).toBe(true);
		expect(rec.status).toBe("live");
	});

	it("the workspace no longer exists → the checkout may stay (said so), the branch is deleted, the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		git(repo, "worktree", "remove", path);
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: gone(), git: gitReal }, launches, rec })).toBe(ALREADY_GONE(path));
		expect(branchExists(repo)).toBe("");
		expect(rec.status).toBe("closed");
	});

	it("checkout and workspace both gone already → nothing is judged, the branch is deleted, the record ends", async () => {
		const { repo, path } = repoWithWorktree();
		git(repo, "worktree", "remove", "--force", path);
		const { launches, rec } = launched(path);

		expect(await closeWorktree({ deps: { client: gone(), git: gitReal }, launches, rec })).toBe(ALREADY_GONE(path));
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
			"wk NO cerrado — herdr worktree.remove: agent_running — an agent still runs there; sigue siendo de esta sesión; si persiste: a mano: herdr worktree remove --force --workspace w9 y git branch -d wk",
		);
		expect(existsSync(path)).toBe(true);
		expect(branchExists(repo)).toBe("wk");
		expect(rec.status).toBe("live");
	});
});
