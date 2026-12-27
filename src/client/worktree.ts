/**
 * Native worktree workspaces (spec §5.3/§5.4, built by #38): `worktree.create`
 * always opens a workspace of its own — a pane whose cwd is the checkout — and
 * `worktree.remove` closes it. Verified live (herdr 0.9.5, #38 Fase 0):
 *
 *   worktree.create {cwd, branch, path, label, focus:false}
 *     → {type:"worktree_created", workspace, tab, root_pane, worktree}
 *       `workspace.worktree` = {repo_root, checkout_path, is_linked_worktree, …}
 *   worktree.remove {workspace_id}
 *     → {type:"worktree_removed", workspace_id, path, forced:false}
 *       NEVER deletes the branch (the extension does, with `git branch -d`);
 *       a dirty checkout is refused with code `dirty_worktree_requires_force`;
 *       an unknown workspace with `workspace_not_found`.
 *
 * `trust_repository` is not sent: the spec's call does not carry it and it made
 * no observable difference live (with it, without it, false). `force` is never
 * sent either: cleanup is conservative (src/lifecycle/worktree.ts).
 */
import { HerdrToolsError } from "../errors.ts";
import { isRecord, peek } from "../herdr-types.ts";
import type { Transport } from "../transport/socket.ts";
import { type CreatedTopology, requiredString } from "./topology.ts";

export interface CreateWorktreeOptions {
	/** The repository (herdr resolves its root): the branch is created from its HEAD. */
	cwd: string;
	/** The branch the checkout is born on. */
	branch: string;
	/** What it is born from (#59): the repository's default branch; herdr's own default when absent. */
	base?: string;
	/** Per-request git trust (#59): a launch passes it always — the repository is the caller's own cwd. */
	trustRepository?: boolean;
	/** `<repo>/../.hd-worktrees/<name>`: where the checkout lives. */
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
		throw HerdrToolsError.validation("herdr worktree.create", `respuesta malformada (esperado worktree_created.workspace + tab + root_pane + worktree): ${peek(result)}`);
	}
	return {
		paneId: requiredString(result.root_pane, "pane_id", "worktree.create"),
		tabId: requiredString(result.tab, "tab_id", "worktree.create"),
		workspaceId: requiredString(result.workspace, "workspace_id", "worktree.create"),
		worktree: { path: requiredString(result.worktree, "path", "worktree.create"), branch: requiredString(result.worktree, "branch", "worktree.create") },
	};
}

/** Without `force`: a dirty checkout is herdr's refusal, travelled as `HerdrMethodError`. */
export async function removeWorktree(transport: Transport, workspaceId: string): Promise<WorktreeRemoved> {
	const result: unknown = await transport.request("worktree.remove", { workspace_id: workspaceId });
	if (!isRecord(result) || result.type !== "worktree_removed" || typeof result.workspace_id !== "string" || typeof result.path !== "string") {
		throw HerdrToolsError.validation("herdr worktree.remove", `respuesta malformada (esperado worktree_removed): ${peek(result)}`);
	}
	return { workspaceId: result.workspace_id, path: result.path, forced: result.forced === true };
}

