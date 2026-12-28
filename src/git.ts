/**
 * How the extension runs git (spec §5.4, #38): from THIS process, never in a
 * pane — the reads of a worktree launch (`rev-parse`, `symbolic-ref`,
 * `show-ref`; intents/worktree.ts) and `branch -d` in the undo of a failed
 * launch. The settle job judges the checkout itself, in its own shell
 * (`status --porcelain`; the launch's rollback and close). One runner, injectable, so the
 * helpers are testable with real temporary repositories and with a git that
 * refuses. No shell: `execFile` with an argument vector.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

import type { GitResult } from "./intents/worktree.ts";

/** One git call's outcome: exit code and both streams (declared once, in `intents/worktree.ts`). */
export type { GitResult };

export interface GitOptions {
	cwd?: string;
}

/** Resolves with git's exit code and output; a git that cannot even start resolves with code 127. */
export type GitRunner = (args: string[], opts: GitOptions) => Promise<GitResult>;

/** git answers at once on a local repository; beyond this something is wrong (a hung hook, a prompt). */
export const GIT_TIMEOUT_MS = 15_000;
/** What a shell reports for a command it could not run. */
const NOT_RUN_CODE = 127;

export const gitRunner: GitRunner = (args, opts) =>
	new Promise((resolve) => {
		execFile("git", args, { cwd: opts.cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => {
			// A non-zero exit keeps its code; killed by the timeout, not installed, or started in a directory
			// that is not there any more (node reports that as ENOENT too): git did not run.
			const notRun = err !== null && typeof err.code !== "number";
			const code = err === null ? 0 : typeof err.code === "number" ? err.code : NOT_RUN_CODE;
			resolve({ code, stdout, stderr: err !== null && notRun ? `${whyNotRun(err, opts)}${stderr.trim() ? `: ${stderr.trim()}` : ""}` : stderr });
		});
	});

/** Our own wording for a git that did not run: the directory is clearer than node's `spawn git ENOENT`. */
function whyNotRun(err: { code?: number | string | null; message: string }, opts: GitOptions): string {
	if (err.code === "ENOENT" && opts.cwd !== undefined && !existsSync(opts.cwd)) return `directorio inexistente: ${opts.cwd}`;
	return `git no se pudo ejecutar (${err.message})`;
}
