/**
 * The three worktree-related fields of `DispatchEnv` (#38) for a test rig: real git, a setup
 * runner on that client (its own queue, the real clock) and the real conservative cleanup.
 */
import type { HerdrClient } from "../src/client/herdr.ts";
import { gitRunner } from "../src/lifecycle/git.ts";
import type { DispatchRecord } from "../src/lifecycle/registry.ts";
import { createSetupRunner } from "../src/lifecycle/setup.ts";
import { cleanupWorktree } from "../src/lifecycle/worktree.ts";

export function worktreeEnv(client: HerdrClient): { git: typeof gitRunner; setup: ReturnType<typeof createSetupRunner>; cleanup: (record: DispatchRecord) => ReturnType<typeof cleanupWorktree> } {
	return { git: gitRunner, setup: createSetupRunner({ client }), cleanup: (record) => cleanupWorktree({ client, git: gitRunner }, record) };
}
