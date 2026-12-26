/**
 * `src/lifecycle/worktree.ts` (#38, spec §5.3/§5.4): where the worktree lives, and the
 * conservative cleanup — with REAL git repositories and the fake herdr in on-disk mode
 * (its `worktree.create` / `worktree.remove` run git like the live server does).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { gitRunner, type GitRunner } from "../src/lifecycle/git.ts";
import { type DispatchRecord, type WorktreeRef } from "../src/lifecycle/registry.ts";
import { branchFor, cleanupWorktree, decideCleanup, dirtySummary, repoRootOf, worktreePathFor } from "../src/lifecycle/worktree.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Whether the local branch exists (`git branch --list` prints `+ `/`* ` prefixes; git's messages are locale-dependent, its formats are not). */
function hasBranch(repo: string, branch: string): boolean {
	return sh(repo, "branch", "--list", "--format=%(refname:short)", branch) === branch;
}

/** A temporary repo with one commit; `.hd-worktrees/` will be its sibling (removed with the parent tmp dir). */
function tmpRepo(): string {
	const base = mkdtempSync(join(tmpdir(), "herdr-wt-"));
	tmpDirs.push(base);
	const repo = join(base, "repo");
	mkdirSync(repo);
	sh(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "README.md"), "repo de prueba\n");
	sh(repo, "add", "-A");
	sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
	return repo;
}

/** A dispatch record as `herdr_dispatch` registers it for a worktree (topology workspace: the worktree's own). */
function recordOf(repo: string, ids: { workspaceId: string; paneId: string; tabId: string }, name: string, worktree: WorktreeRef): DispatchRecord {
	return { agent: name, taskId: "hd-1", topology: "workspace", targetId: ids.workspaceId, paneId: ids.paneId, tabId: ids.tabId, workspaceId: ids.workspaceId, cwd: worktree.dir, keepOpen: false, createdAt: 0, status: "live", kind: "pi", title: "x", worktree };
}

/** A real worktree opened through the fake (git on disk), with the client and the record to clean it up. */
async function opened(server: FakeHerdr, repo: string, name: string) {
	const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath } });
	const repoRoot = await repoRootOf(gitRunner, repo);
	const created = await client.createWorktree({ cwd: repoRoot, branch: branchFor(name), path: worktreePathFor(repoRoot, name), label: name });
	const record = recordOf(repo, created, name, { repo: repoRoot, dir: created.worktree.path, branch: created.worktree.branch });
	return { client, record, dir: created.worktree.path, branch: created.worktree.branch };
}

describe("decideCleanup (pura, portada de main)", () => {
	it("sucio → conservar (dirty); sin fusionar → conservar (unmerged); limpio y fusionada → remove", () => {
		expect(decideCleanup("?? sucio.txt", true)).toEqual({ action: "keep", reason: "dirty" });
		expect(decideCleanup(" M src/a.ts\n", false)).toEqual({ action: "keep", reason: "dirty" });
		expect(decideCleanup("", false)).toEqual({ action: "keep", reason: "unmerged" });
		expect(decideCleanup("  \n", true)).toEqual({ action: "remove" });
	});
});

describe("dirtySummary (pura): qué está sucio, dicho en la nota", () => {
	it("las entradas del porcelain tal cual (?? sin seguimiento, M modificado), las 5 primeras; el resto contado", () => {
		expect(dirtySummary("?? wip.txt")).toBe("?? wip.txt");
		expect(dirtySummary(" M src/a.ts\n?? b.txt\n")).toBe(" M src/a.ts, ?? b.txt");
		const seven = ["a", "b", "c", "d", "e", "f", "g"].map((f) => `?? ${f}.txt`).join("\n");
		expect(dirtySummary(seven)).toBe("?? a.txt, ?? b.txt, ?? c.txt, ?? d.txt, ?? e.txt … (+2 más)");
	});
});

describe("dónde vive el worktree (puras)", () => {
	it("<repoRoot>/../.hd-worktrees/<name> y la rama hd/<name>", () => {
		expect(worktreePathFor("/home/kx/dev/pi-herdr", "t-uno")).toBe("/home/kx/dev/.hd-worktrees/t-uno");
		expect(worktreePathFor("/repo", "x")).toBe("/.hd-worktrees/x");
		expect(branchFor("t-uno")).toBe("hd/t-uno");
	});
});

describe("repoRootOf (git real)", () => {
	it("la raíz del repo que contiene cwd, desde un subdirectorio; fuera de un repo → error claro", async () => {
		const repo = tmpRepo();
		mkdirSync(join(repo, "src", "deep"), { recursive: true });
		expect(await repoRootOf(gitRunner, join(repo, "src", "deep"))).toBe(repo);
		const err = await repoRootOf(gitRunner, tmpdir()).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HerdrToolsError);
		// git's stderr is in the user's locale (Spanish here): quoted, never matched
		expect((err as Error).message).toMatch(/^herdr-tools: herdr_dispatch worktree "\/tmp" — no está en un repo git \(worktree:true lo requiere\): fatal: /);
	});
});

describe("cleanupWorktree: conservador, con git real y el fake en disco", () => {
	it("limpio y fusionada → worktree.remove SIN force + git branch -d: desaparecen directorio y rama; una nota", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "limpio");
		expect(existsSync(dir)).toBe(true);
		expect(hasBranch(repo, branch)).toBe(true);
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result).toEqual({ removed: true, kept: undefined, notes: [`worktree ${dir} y rama ${branch} eliminados`] });
		expect(fake.requests.filter((r) => r.method === "worktree.remove").map((r) => r.params)).toEqual([{ workspace_id: record.workspaceId }]);
		expect(existsSync(dir)).toBe(false);
		expect(hasBranch(repo, branch)).toBe(false);
		expect(sh(repo, "worktree", "list")).not.toContain(dir);
	});

	it("sucio (fichero sin commitear) → se conservan directorio y rama, sin llamar a worktree.remove; nota dirty", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "sucio");
		writeFileSync(join(dir, "wip.txt"), "trabajo a medias\n");
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result).toEqual({ removed: false, kept: "dirty", notes: [`worktree ${dir} conservado: tiene cambios sin commitear (dirty: ?? wip.txt) — revisalos a mano`] });
		expect(fake.requests.some((r) => r.method === "worktree.remove")).toBe(false);
		expect(existsSync(join(dir, "wip.txt"))).toBe(true);
		expect(hasBranch(repo, branch)).toBe(true);
	});

	it("limpia pero con un commit sin fusionar → se conservan; nota unmerged (worktree.remove NO protege los commits: por eso se comprueba antes)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "rama");
		writeFileSync(join(dir, "feature.txt"), "un commit en la rama\n");
		sh(dir, "add", "-A");
		sh(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "trabajo en la rama");
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result).toEqual({ removed: false, kept: "unmerged", notes: [`worktree ${dir} conservado: la rama ${branch} tiene commits sin fusionar en HEAD de ${repo} — revísala a mano`] });
		expect(fake.requests.some((r) => r.method === "worktree.remove")).toBe(false);
		expect(existsSync(dir)).toBe(true);
		expect(hasBranch(repo, branch)).toBe(true);
		// the branch merged afterwards (fast-forward of main): the next cleanup removes it
		sh(repo, "merge", "-q", branch);
		expect(await cleanupWorktree({ client, git: gitRunner }, record)).toMatchObject({ removed: true });
		expect(existsSync(dir)).toBe(false);
	});

	it("git branch -d se niega → el worktree se fue, la rama se conserva y la nota lo dice (nunca -D)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "terco");
		const refusing: GitRunner = async (args, opts) =>
			args.includes("-d") ? { code: 1, stdout: "", stderr: "error: the branch 'hd/terco' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D hd/terco'." } : gitRunner(args, opts);
		const result = await cleanupWorktree({ client, git: refusing }, record);
		expect(result).toEqual({
			removed: true,
			kept: undefined,
			notes: [`worktree ${dir} eliminado; la rama ${branch} NO se borró (git se negó: error: the branch 'hd/terco' is not fully merged) — se conserva`],
		});
		expect(existsSync(dir)).toBe(false);
		expect(hasBranch(repo, branch)).toBe(true);
		expect(fake.requests.some((r) => r.method === "worktree.remove" && "force" in r.params)).toBe(false);
	});

	it("herdr se niega a quitar el worktree (dirty_worktree_requires_force, p. ej. una carrera con el status) → se conserva todo, con el error de herdr en la nota", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		fake.on("worktree.remove", () => ({ error: { code: "dirty_worktree_requires_force", message: "fatal: '/x/.hd-worktrees/carrera' contains modified or untracked files, use --force to delete it" } }));
		const repo = tmpRepo();
		const { client, record, dir } = await opened(fake, repo, "carrera");
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result).toEqual({ removed: false, kept: "dirty", notes: [`worktree ${dir} conservado: herdr worktree.remove: dirty_worktree_requires_force — fatal: '/x/.hd-worktrees/carrera' contains modified or untracked files, use --force to delete it`] });
		expect(existsSync(dir)).toBe(true);
	});

	it("el workspace ya no existe en herdr (workspace_not_found: cerrado a mano, herdr reiniciado) → nada se fuerza; la nota dice que NO se pudo limpiar y cómo borrarlo a mano (no lo llama \"conservado\")", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		fake.on("worktree.remove", () => ({ error: { code: "workspace_not_found", message: "no such workspace 'w3'" } }));
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "fantasma");
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result).toEqual({
			removed: false,
			kept: undefined,
			notes: [`worktree ${dir} NO se pudo limpiar: su workspace ya no existe en herdr (herdr worktree.remove: workspace_not_found — no such workspace 'w3') — bórralo a mano: git worktree remove '${dir}' && git branch -d '${branch}'`],
		});
		expect(existsSync(dir)).toBe(true);
		expect(hasBranch(repo, branch)).toBe(true);
	});

	it("el worktree ya no está en disco (borrado a mano) → no se puede leer su estado: se conserva la rama y la nota lo dice", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = tmpRepo();
		const { client, record, dir, branch } = await opened(fake, repo, "fantasma");
		sh(repo, "worktree", "remove", dir);
		const result = await cleanupWorktree({ client, git: gitRunner }, record);
		expect(result.removed).toBe(false);
		expect(result.notes[0]).toMatch(/^worktree \/.*\/\.hd-worktrees\/fantasma conservado: no se pudo leer su estado \(git status: directorio inexistente: .*\) — revísalo a mano$/);
		expect(hasBranch(repo, branch)).toBe(true);
	});

	it("un record sin worktree no toca nada", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		const record: DispatchRecord = { agent: "x", taskId: "hd-1", topology: "tab", targetId: "w1:t1", paneId: "w1:p1", tabId: "w1:t1", workspaceId: "w1", cwd: "/tmp", keepOpen: false, createdAt: 0, status: "live", kind: "pi", title: "x" };
		const git = async (): Promise<never> => {
			throw new Error("must not run");
		};
		expect(await cleanupWorktree({ client, git }, record)).toEqual({ removed: false, kept: undefined, notes: [] });
		expect(fake.requests).toEqual([]); // not even the ping: nothing was asked of herdr
	});
});
