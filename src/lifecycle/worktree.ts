/**
 * Native worktree of a dispatch (spec §5.3/§5.4, built by #38): where it lives
 * and how it is cleaned up — conservatively, never destroying work.
 *
 * Herdr creates the worktree AND the workspace around it (`worktree.create`);
 * this module only decides where (`<repo>/../.hd-worktrees/<name>`, branch
 * `hd/<name>`) and, when the dispatch is over, whether it goes:
 *
 *   `git -C <dir> status --porcelain` dirty       → keep (dirty)
 *   branch not in `git -C <repo> branch --merged HEAD` → keep (unmerged)
 *   otherwise: `worktree.remove {workspace_id}` (never `force`: it closes the
 *   workspace, the agent inside included) and `git -C <repo> branch -d` (never
 *   `-D`: when git refuses, the branch stays and the note says so).
 *   When herdr no longer knows the workspace (closed by hand, herdr restarted)
 *   nothing removes the checkout: it stays, and the note says so — and how to
 *   remove it by hand. It never passes for a deliberate "conservado".
 *
 * Verified live (Fase 0, #38): `worktree.remove` refuses a dirty checkout with
 * `dirty_worktree_requires_force`, NEVER deletes the branch, and does NOT
 * protect unmerged commits — hence the merged check BEFORE it; `branch -d`
 * refuses while the worktree is still mounted — hence AFTER it. git runs from
 * this process (`GitRunner`), never in a pane.
 *
 * `cleanupWorktree` never throws: every failure is a note in its result.
 */
import { dirname, join } from "node:path";

import type { HerdrClient } from "../client/herdr.ts";
import { HerdrMethodError, HerdrToolsError, withoutPrefix } from "../errors.ts";
import type { DispatchRecord, WorktreeRef } from "./registry.ts";
import type { GitRunner } from "./git.ts";

/** Sibling directory of the repository that holds the dispatch worktrees. */
export const WORKTREES_DIR = ".hd-worktrees";
/** Every dispatch branch starts with this. */
export const BRANCH_PREFIX = "hd/";

export type CleanupDecision = { action: "remove" } | { action: "keep"; reason: "dirty" | "unmerged" };

/** Pure: decides on the porcelain status and whether the branch is merged into HEAD. */
export function decideCleanup(statusPorcelain: string, mergedIntoHead: boolean): CleanupDecision {
	if (statusPorcelain.trim() !== "") return { action: "keep", reason: "dirty" };
	if (!mergedIntoHead) return { action: "keep", reason: "unmerged" };
	return { action: "remove" };
}

/** How many `status --porcelain` entries the dirty note names before it only counts the rest. */
export const DIRTY_NOTE_ENTRIES = 5;

/**
 * Pure: what is dirty, for the note — the first porcelain entries as git prints them (`?? file`,
 * ` M file`), then how many more there are. A setup that leaves `.venv`/`node_modules` without a
 * `.gitignore` keeps every settle's worktree: the note has to say WHAT is dirty.
 */
export function dirtySummary(statusPorcelain: string): string {
	const entries = statusPorcelain.split("\n").map((line) => line.trimEnd()).filter((line) => line !== "");
	const shown = entries.slice(0, DIRTY_NOTE_ENTRIES).join(", ");
	return entries.length > DIRTY_NOTE_ENTRIES ? `${shown} … (+${entries.length - DIRTY_NOTE_ENTRIES} más)` : shown;
}

/** `<repoRoot>/../.hd-worktrees/<name>` (spec §5.3). */
export function worktreePathFor(repoRoot: string, name: string): string {
	return join(dirname(repoRoot), WORKTREES_DIR, name);
}

export function branchFor(name: string): string {
	return `${BRANCH_PREFIX}${name}`;
}

/** The repository that contains `cwd` (`git rev-parse --show-toplevel`); a §10 error when there is none. */
export async function repoRootOf(git: GitRunner, cwd: string): Promise<string> {
	const top = await git(["rev-parse", "--show-toplevel"], { cwd });
	if (top.code !== 0) {
		throw HerdrToolsError.validation(`herdr_dispatch worktree ${JSON.stringify(cwd)}`, `no está en un repo git (worktree:true lo requiere): ${firstLine(top.stderr) || `git salió con código ${top.code}`}`);
	}
	return top.stdout.trim().split("\n")[0] ?? "";
}

/** What the cleanup did: `removed` (the checkout is gone), why it was kept, and the notes that say it. */
export interface WorktreeCleanup {
	removed: boolean;
	kept?: "dirty" | "unmerged";
	notes: string[];
}

/** Only what the cleanup needs from the client: the worktree removal, without force. */
export type WorktreeClient = Pick<HerdrClient, "removeWorktree">;

/** herdr's code when the checkout is dirty and `force` was not given (verified live). */
export const DIRTY_WORKTREE_CODE = "dirty_worktree_requires_force";
/** herdr's code when the workspace of the worktree is already gone (verified live, #38: closing the workspace by hand). */
export const WORKSPACE_NOT_FOUND_CODE = "workspace_not_found";

/**
 * Conservative cleanup of a dispatch's worktree. A record without one is a no-op.
 * Nothing is ever forced, nothing is ever thrown: the outcome travels in the notes.
 */
export async function cleanupWorktree(deps: { client: WorktreeClient; git: GitRunner }, record: DispatchRecord): Promise<WorktreeCleanup> {
	const { client, git } = deps;
	const wt = record.worktree;
	if (!wt) return { removed: false, notes: [] };
	const kept = (reason: "dirty" | "unmerged" | undefined, note: string): WorktreeCleanup => ({ removed: false, kept: reason, notes: [note] });
	const what = `worktree ${wt.dir}`;

	const status = await git(["status", "--porcelain"], { cwd: wt.dir });
	if (status.code !== 0) return kept(undefined, `${what} conservado: no se pudo leer su estado (git status: ${firstLine(status.stderr) || `código ${status.code}`}) — revísalo a mano`);
	const merged = await git(["branch", "--merged", "HEAD"], { cwd: wt.repo });
	if (merged.code !== 0) return kept(undefined, `${what} conservado: no se pudo comprobar si ${wt.branch} está fusionada (git branch: ${firstLine(merged.stderr) || `código ${merged.code}`}) — revísalo a mano`);
	const decision = decideCleanup(status.stdout, mergedBranches(merged.stdout).has(wt.branch));
	if (decision.action === "keep") {
		return kept(decision.reason, decision.reason === "dirty" ? `${what} conservado: tiene cambios sin commitear (dirty: ${dirtySummary(status.stdout)}) — revisalos a mano` : `${what} conservado: la rama ${wt.branch} tiene commits sin fusionar en HEAD de ${wt.repo} — revísala a mano`);
	}
	try {
		await client.removeWorktree(record.workspaceId);
	} catch (err) {
		const code = err instanceof HerdrMethodError ? err.code : undefined;
		if (code === WORKSPACE_NOT_FOUND_CODE) {
			// Nothing can go through herdr any more: left as is, said as such, with the way out.
			return kept(undefined, `${what} NO se pudo limpiar: su workspace ya no existe en herdr (${withoutPrefix(err)}) — bórralo a mano: git worktree remove ${shellQuote(wt.dir)} && git branch -d ${shellQuote(wt.branch)}`);
		}
		// A dirty checkout herdr saw and the status did not (a race): dirty all the same. Anything else: kept, said.
		const dirty = code === DIRTY_WORKTREE_CODE;
		return kept(dirty ? "dirty" : undefined, `${what} conservado: ${withoutPrefix(err)}`);
	}
	const deleted = await git(["branch", "-d", "--", wt.branch], { cwd: wt.repo });
	if (deleted.code !== 0) {
		return { removed: true, notes: [`${what} eliminado; la rama ${wt.branch} NO se borró (git se negó: ${firstLine(deleted.stderr)}) — se conserva`] };
	}
	return { removed: true, notes: [`${what} y rama ${wt.branch} eliminados`] };
}

/**
 * The cleanup's outcome whatever happened: one that threw is a note too (`⚠`), never an
 * exception — the end of a dispatch must not be lost to its cleanup. No worktree: nothing.
 */
export async function guardedCleanup<R extends Pick<DispatchRecord, "worktree">>(record: R, cleanup: (record: R) => Promise<WorktreeCleanup>): Promise<WorktreeCleanup> {
	if (!record.worktree) return { removed: false, notes: [] };
	try {
		return await cleanup(record);
	} catch (err) {
		return { removed: false, notes: [`⚠ cleanup del worktree ${record.worktree.dir} falló: ${withoutPrefix(err)}`] };
	}
}

/** `git branch --merged HEAD` lists one branch per line, prefixed `* ` (current) or `+ ` (mounted in a worktree). */
function mergedBranches(stdout: string): Set<string> {
	return new Set(
		stdout
			.split("\n")
			.map((line) => line.replace(/^[*+]\s*/, "").trim())
			.filter((line) => line !== ""),
	);
}

/** A word for the user's shell (POSIX and fish alike): single-quoted, a quote inside escaped the POSIX way. */
function shellQuote(word: string): string {
	return `'${word.replace(/'/g, `'\\\\''`)}'`;
}

function firstLine(text: string): string {
	return text.trim().split("\n")[0] ?? "";
}
