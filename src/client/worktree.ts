/**
 * Native worktree workspaces (spec §5.3/§5.4, built by #38): `worktree.create`
 * always opens a workspace of its own — a pane whose cwd is the checkout — and
 * `worktree.remove` closes it. Verified live (herdr 0.9.5, #38 Fase 0 and #59):
 *
 *   worktree.create {cwd, branch, base?, path, label, focus:false, trust_repository?}
 *     → {type:"worktree_created", workspace, tab, root_pane, worktree}
 *       `workspace.worktree` = {repo_root, checkout_path, is_linked_worktree, …}
 *   worktree.remove {workspace_id, force?:bool}
 *     → {type:"worktree_removed", workspace_id, path, forced}
 *       NEVER deletes the branch (the extension does, with `git branch -d` after it);
 *       a dirty checkout is refused with code `dirty_worktree_requires_force` unless
 *       `force` is sent; an unknown workspace with `workspace_not_found`.
 *
 * `trust_repository` is optional per call (#59): the launch passes `true` — the
 * repository is the caller's own cwd. `force` is sent by the launch's undo only
 * (intents/launch.ts, when the agent was never started).
 *
 * A malformed answer is a `MalformedCreateError` like those of the other three creations (#69): it carries
 * the ids the reply did have, so the launch's undo locates and removes the worktree instead of assuming nothing
 * was created (NUT-177).
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, peek } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";
import { createdId, malformed, type CreatedTopology } from "./topology.ts";

export interface CreateWorktreeOptions {
	/** The repository (herdr resolves its root; its main checkout or any linked worktree of it). */
	cwd: string;
	/** The branch the checkout is born on. */
	branch: string;
	/** What it is born from (#59): the repository's default branch; herdr's own default when absent. */
	base?: string;
	/** Per-request git trust (#59): a launch passes it always — the repository is the caller's own cwd. */
	trustRepository?: boolean;
	/** Where the checkout lives: v1 `<repo>/../.hd-worktrees/<name>`; a launch the convention path `~/.local/share/herdr/worktrees/<repo>/<name>` (#59). */
	path: string;
	label: string;
}

/** What a worktree creation answers: the ids of the workspace it opened plus the checkout. */
export interface CreatedWorktree extends CreatedTopology {
	worktree: WorktreeCheckout;
}

export interface WorktreeCheckout {
	path: string;
	branch: string;
}

/** Whether a creation answer is a worktree's (it carries the checkout). */
export function hasWorktree(created: CreatedTopology): created is CreatedWorktree {
	return "worktree" in created && typeof created.worktree === "object" && created.worktree !== null;
}

/** `worktree_removed` as the client keeps it. */
export interface WorktreeRemoved {
	workspaceId: string;
	path: string;
	forced: boolean;
}

export async function createWorktree(transport: Transport, opts: CreateWorktreeOptions): Promise<CreatedWorktree> {
	const result: unknown = await transport.request("worktree.create", {
		cwd: opts.cwd,
		branch: opts.branch,
		...(opts.base === undefined ? {} : { base: opts.base }),
		path: opts.path,
		label: opts.label,
		focus: false,
		...(opts.trustRepository ? { trust_repository: true } : {}),
	});
	if (!isRecord(result) || result.type !== "worktree_created" || !isRecord(result.workspace) || !isRecord(result.tab) || !isRecord(result.root_pane) || !isRecord(result.worktree)) {
		throw malformed("worktree.create", `respuesta malformada (esperado worktree_created.workspace + tab + root_pane + worktree): ${peek(result)}`, result);
	}
	return {
		paneId: createdId(result.root_pane, "pane_id", "worktree.create", result),
		tabId: createdId(result.tab, "tab_id", "worktree.create", result),
		workspaceId: createdId(result.workspace, "workspace_id", "worktree.create", result),
		worktree: { path: createdId(result.worktree, "path", "worktree.create", result), branch: createdId(result.worktree, "branch", "worktree.create", result) },
	};
}

export interface RemoveWorktreeOptions {
	/**
	 * Remove a checkout with modified or untracked files too (herdr's `--force`; verified live on the wire,
	 * #59). Only the launch's undo sends it, and only when the agent was never started.
	 */
	force?: boolean;
}

/** Without `force`: a dirty checkout is herdr's refusal (`dirty_worktree_requires_force`), travelled as `HerdrMethodError`. */
export async function removeWorktree(transport: Transport, workspaceId: string, opts: RemoveWorktreeOptions = {}): Promise<WorktreeRemoved> {
	const result: unknown = await transport.request("worktree.remove", { workspace_id: workspaceId, ...(opts.force ? { force: true } : {}) });
	if (!isRecord(result) || result.type !== "worktree_removed" || typeof result.workspace_id !== "string" || typeof result.path !== "string") {
		throw HerdrToolsError.validation("herdr worktree.remove", `respuesta malformada (esperado worktree_removed): ${peek(result)}`);
	}
	return { workspaceId: result.workspace_id, path: result.path, forced: result.forced === true };
}

