/**
 * A launch inside a git repository (#59; spec D7): where the worktree lives, which
 * branch it is born from, what installs the dependency in it — and the line typed
 * into its pane to run that setup. Pure helpers behind the injectable `Git` interface
 * (tests never spawn git, except the one on-disk test; the one production runner is
 * `gitRunner`, src/git.ts). Everything that talks to herdr goes through the transports.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { HerdrToolsError } from "../errors.ts";
import type { SessionSnapshot } from "../herdr-types.ts";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * The local git calls a worktree launch needs (R-59c): the reads `rev-parse --show-toplevel`
 * and `rev-parse --git-common-dir` (the repo and its main checkout), `symbolic-ref` (the base),
 * `show-ref` (does the branch exist), and — when a launch is closed by the D7 rule —
 * `status --porcelain` (is the checkout clean) and `merge-base --is-ancestor` (is the branch
 * in its base); plus `branch -d` in the undo of a failed launch and in that close (never `-D`;
 * a refusal is a note, not a failure), and `worktree remove` (NUT-212: the checkout alone, the workspace
 * kept). `gitRunner` (src/git.ts) satisfies it.
 */
export interface Git {
	run(args: string[], opts: { cwd: string }): Promise<GitResult>;
}

/** Where herdr keeps the worktrees it creates: `~/.local/share/herdr/worktrees/<repo>/<name>` (the convention path). */
export function worktreesHome(): string {
	return join(homedir(), ".local", "share", "herdr", "worktrees");
}

/** The repository that contains a cwd: its toplevel, and the name of the main checkout (the path segment). */
export interface Repo {
	/** `git rev-parse --show-toplevel`: where the lockfile is read and git runs. Inside a linked worktree, that worktree's root. */
	root: string;
	/**
	 * The repository's own name (`--git-common-dir` → dirname → basename): the same from the main
	 * checkout and from any linked worktree of it, so launches from all of them nest in one directory.
	 */
	name: string;
	/** The main checkout (the common dir's parent): where a worktree's branch can be deleted once the worktree is gone; undefined where git does not say. */
	mainCheckout?: string;
}

/** `~/.local/share/herdr/worktrees/<repo>/<name>`: the checkout of a launch named `name` in a repository named `repoName`. */
export function conventionWorktreePathFor(repoName: string, name: string): string {
	return join(worktreesHome(), repoName, name);
}

/** The repository that contains `cwd`, or undefined outside a repository. */
export async function findRepoRoot(git: Git, cwd: string): Promise<Repo | undefined> {
	const top = await git.run(["rev-parse", "--show-toplevel"], { cwd });
	const root = top.code === 0 ? top.stdout.trim().split("\n")[0] : "";
	if (root === "") return undefined;
	const mainCheckout = await mainCheckoutOf(git, cwd);
	// The repository is named by its main checkout; a git that does not say which one leaves the toplevel's name.
	return { root, name: basename(mainCheckout ?? root), ...(mainCheckout !== undefined ? { mainCheckout } : {}) };
}

/** The main checkout of a linked worktree: the parent of `--git-common-dir` (absolute); undefined where git does not say (not a repository, or a git without the flag). */
export async function mainCheckoutOf(git: Git, cwd: string): Promise<string | undefined> {
	const common = await git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
	const dir = common.code === 0 ? common.stdout.trim().split("\n")[0] : "";
	// A git that does not know the flag leaves the toplevel's name (`.git` relative): not a main checkout path.
	return dir !== "" && isAbsolute(dir) ? dirname(dir) : undefined;
}

/**
 * NUT-149: whether two paths name one checkout — the same string, or one of them through a symlink. A launch
 * record keeps its convention path as written (`~` from a symlinked HOME) while git's `--show-toplevel` is the
 * realpath: compared as strings, the owner of a joined worktree is never matched and the launch falls back to
 * the linked-worktree refusal. A path that cannot be resolved counts only as itself.
 */
export function sameCheckout(a: string, b: string): boolean {
	if (a === b) return true;
	const real = (p: string): string => {
		try {
			return realpathSync.native(p);
		} catch {
			return p;
		}
	};
	return real(a) === real(b);
}

/** A path without its trailing slashes (a cwd as herdr reports one, `…/`, against one as given). */
export function noSlash(p: string): string {
	return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/**
 * NUT-235: a folder holds one workspace per herdr session — a second workspace on a cwd a live workspace already sits in
 * (any of its panes has that cwd, both normalized like `sameCheckout`) is refused, before anything is created: the error
 * names the workspace and its label.
 */
export function refuseSecondWorkspace(snapshot: SessionSnapshot, cwd: string): void {
	const pane = snapshot.panes.find((p) => typeof p.cwd === "string" && p.cwd !== "" && sameCheckout(noSlash(p.cwd), noSlash(cwd)));
	const existing = snapshot.workspaces.find((w) => w.workspace_id === pane?.workspace_id);
	if (existing !== undefined) {
		throw HerdrToolsError.validation(`workspace for ${cwd} already exists: ${existing.workspace_id} "${existing.label}"`, "launch a tab there (no topology) or close it first");
	}
}

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** Whether the checkout has uncommitted changes (`status --porcelain`), and how many entries it lists. */
export async function checkoutState(git: Git, cwd: string): Promise<{ clean: boolean; changes: number }> {
	const status = await git.run(["status", "--porcelain"], { cwd });
	if (status.code !== 0) throw HerdrToolsError.validation("git status --porcelain", `failed in ${cwd}: ${firstLine(status.stderr)}`);
	const changes = status.stdout.split("\n").filter((l) => l.trim() !== "").length;
	return { clean: changes === 0, changes };
}

/** Whether every commit of `branch` is already in `base` (`merge-base --is-ancestor`): what `branch -d` would accept. */
export async function isMergedInto({ git, repoRoot, branch, base }: { git: Git; repoRoot: string; branch: string; base: string }): Promise<boolean> {
	const answer = await git.run(["merge-base", "--is-ancestor", branch, base], { cwd: repoRoot });
	return answer.code === 0;
}

/** The branch a worktree is born from: the repository's `HEAD` on `origin/HEAD`, else `main`. */
export async function defaultBranch(git: Git, repoRoot: string): Promise<string> {
	const head = await git.run(["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd: repoRoot });
	const prefix = "refs/remotes/origin/";
	const ref = head.code === 0 ? head.stdout.trim() : "";
	return ref.startsWith(prefix) ? ref.slice(prefix.length) : "main";
}

/** Whether the repository already has a local branch with that name (`git show-ref --verify --quiet`). */
export async function branchExists(git: Git, repoRoot: string, branch: string): Promise<boolean> {
	const ref = await git.run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoRoot });
	return ref.code === 0;
}

/** What `git branch -d` said: the branch deleted, or git's reason for keeping it (first line: «not fully merged»). */
export type BranchDeletion = { deleted: true } | { deleted: false; reason: string };

/**
 * Deletes the branch of a launch that was undone (`git branch -d`, never `-D`: unmerged work stays).
 * Run it after `worktree.remove` succeeded — git refuses while the worktree is still mounted.
 * A refusal is an answer, not a throw.
 */
export async function deleteBranch(git: Git, repoRoot: string, branch: string): Promise<BranchDeletion> {
	const res = await git.run(["branch", "-d", branch], { cwd: repoRoot });
	if (res.code === 0) return { deleted: true };
	const reason = res.stderr.trim().split("\n")[0] || res.stdout.trim().split("\n")[0] || `git exited with code ${res.code}`;
	return { deleted: false, reason };
}

/** Git's reason when the main checkout cannot be named: nothing can be removed from it nor deleted in it. */
export const NO_MAIN_CHECKOUT = "git did not say which the main checkout is";

/** What `git worktree remove <path>` said: the checkout removed, or git's reason for keeping it (first line). */
export type WorktreeRemoval = { removed: true } | { removed: false; reason: string };

/**
 * Removes a worktree by its path from the main checkout (`git worktree remove`, never `--force`: a dirty or a locked
 * checkout stays) — NUT-243, for a launch whose herdr workspace is gone already, so `worktree.remove` has nothing
 * to act on. A refusal is an answer, not a throw.
 */
export async function removeWorktreeByPath(git: Git, repoRoot: string, path: string): Promise<WorktreeRemoval> {
	const res = await git.run(["worktree", "remove", path], { cwd: repoRoot });
	if (res.code === 0) return { removed: true };
	const reason = res.stderr.trim().split("\n")[0] || res.stdout.trim().split("\n")[0] || `git exited with code ${res.code}`;
	return { removed: false, reason };
}

/** Whether a worktree directory of that name is already there (left by an earlier launch, or mounted). */
export function worktreeDirExists(path: string): boolean {
	return existsSync(path);
}

/**
 * Lockfile → install command. The ORDER is the priority (spec §5.3): pnpm > bun > yarn
 * > uv > npm (`package-lock.json` last: often legacy in transitioning repos). Every
 * command honours the lockfile instead of rewriting it.
 */
export const LOCKFILE_COMMANDS: readonly { readonly file: string; readonly command: string }[] = [
	{ file: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile" },
	{ file: "bun.lock", command: "bun install" },
	{ file: "bun.lockb", command: "bun install" },
	{ file: "yarn.lock", command: "yarn install --immutable" },
	{ file: "uv.lock", command: "uv sync --locked" },
	{ file: "package-lock.json", command: "npm ci" },
];
const LOCKFILE_NAMES = LOCKFILE_COMMANDS.map((entry) => entry.file).filter((file, index, all) => all.indexOf(file) === index);

export const SETUP_NONE = "none";
export const SETUP_AUTO = "auto";

/** Pure (plus the filesystem): the first known lockfile by priority, or undefined. */
export function detectSetupCommand(repoRoot: string): string | undefined {
	for (const { file, command } of LOCKFILE_COMMANDS) {
		if (existsSync(join(repoRoot, file))) return command;
	}
	return undefined;
}

/** The names of the lockfiles the auto-detection knows, for the error that suggests a way out. */
export function lockfileNames(): string[] {
	return [...LOCKFILE_NAMES];
}

/**
 * One literal setup line, as the pane's shell will run it (surrounding whitespace and a trailing `;`
 * dropped: `cmd ; && printf …` is a syntax error in every shell). A line with line breaks, ending in a
 * connector (`&`, `|`, `\`), with a `;` inside, with a background `&` (one that is not part of `&&`,
 * `>&` or `&>`; NUT-183) or starting with `#` → error: the pane types ONE complete line in the user's interactive
 * shell, and only its END can be certified — a backgrounded command outlives that end, so the sentinel
 * would print while it still runs. No quoting-aware parsing: a `&` inside quotes is refused too.
 */
export function assertSetupLiteral(raw: string, tool: string): string {
	const literal = raw.trim().replace(/(?:\s*;)+$/, "");
	if (/[\r\n]/.test(literal)) {
		throw HerdrToolsError.validation(`${tool} setupCommand`, "one single line, please (received with line breaks): chain with &&");
	}
	const quoted = JSON.stringify(raw);
	if (literal.startsWith("#")) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, 'starts with "#": in the shell it is a comment and nothing would run (it would die at the 10 min timeout)');
	}
	if (literal.includes(";")) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, 'carries ";": the sentinel only certifies the last simple command (npm ci; echo ok would say OK even if npm ci failed) — chain with &&');
	}
	const open = literal.match(/(&&|\|\||[&|\\])$/)?.[1];
	if (open !== undefined) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, `ends with "${open}": the command is incomplete and its end cannot be certified`);
	}
	// NUT-183: an `&` that is not part of `&&` backgrounds a command — typed as `npm ci & echo started &&
	// printf … OK`, the sentinel prints while npm ci still runs. Checked AFTER the trailing connector, so
	// `cmd &` keeps its incomplete-command message; `&&` and the redirects (`>&`, `&>`) are stripped first,
	// so their `&` never counts — a foreground redirect is certifiable.
	if (literal.replace(/&&|&>|>&/g, "").includes("&")) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, 'carries "&" (not &&): a background command cannot be certified (npm ci & echo ok would say OK while npm ci still runs) — remove the "&" or chain with &&');
	}
	return literal;
}

/** Why a worktree launch runs no setup: the user asked for none, or the repository has no known lockfile. */
export type NoSetup = "none" | "no-lockfile";

/** What a launch runs in the worktree's pane before the agent starts: one command, or none — said which way (as `BranchDeletion`, a real union). */
export type LaunchSetup = { command: string } | { none: NoSetup };

/**
 * What a launch runs in the worktree before the agent starts: absent or `"auto"` → what the
 * repository's lockfile says (nothing known → nothing); `"none"` → nothing; anything else → that one line.
 */
export function launchSetup(setupCommand: string | undefined, repoRoot: string): LaunchSetup {
	if (setupCommand === undefined) return noSetup(detectSetupCommand(repoRoot), "no-lockfile");
	const command = setupCommand.trim();
	if (command === "") {
		throw HerdrToolsError.validation("herdr_launch setupCommand", `empty: use "${SETUP_NONE}" to turn the setup off or give a real command`);
	}
	if (command === SETUP_NONE) return { none: "none" };
	if (command === SETUP_AUTO) return noSetup(detectSetupCommand(repoRoot), "no-lockfile");
	return { command: assertSetupLiteral(setupCommand, "herdr_launch") };
}

function noSetup(command: string | undefined, none: NoSetup): LaunchSetup {
	return command === undefined ? { none } : { command };
}

/** The setup's own timeout (spec: 10 min); herdr's control commands stay at 15 s. Injected, so tests use milliseconds (R-59d). */
export const SETUP_TIMEOUT_MS = 600_000;
/** Raw lines of the pane the wait searches and the error quotes (spec). */
export const SETUP_LINES = 40;
/** About how much of the pane's output a failed setup's error carries (spec): the END of it, one rule for v1 and the launch. */
export const SETUP_OUTPUT_TAIL_CHARS = 2_000;
/** What the typed command prints last (spec §5.3): the shell's printf wraps it into the sentinel — never typed whole. */
const OUTCOME_OK = "OK";
const OUTCOME_FAIL = "FAIL";
/** The sentinel's final line, alone on its line: OK or FAIL, optional trailing whitespace. Rust regex (herdr's). */
export const SETUP_SENTINEL_RE = `^__HERDR_SETUP_(${OUTCOME_OK}|${OUTCOME_FAIL})__\\s*$`;
/** The FAIL sentinel as the pane prints it. */
export const SENTINEL_FAIL = `__HERDR_SETUP_${OUTCOME_FAIL}__`;
/** The same in JS, for the line herdr matched: a FAIL decides the setup. */
export const SENTINEL_FAIL_RE = new RegExp(`^${SENTINEL_FAIL}\\s*$`);

/** The line typed into the root pane: the command, then the sentinel — portable `a && b || c`. */
export function setupCommandLine(command: string): string {
	return `${command} && printf '__HERDR_SETUP_%s__\\n' ${OUTCOME_OK} || printf '__HERDR_SETUP_%s__\\n' ${OUTCOME_FAIL}`;
}

/** The last sentinel line of a pane read (the one that decides the setup), or undefined when none was printed. */
export function lastSetupOutcome(lines: readonly string[]): "OK" | "FAIL" | undefined {
	const re = new RegExp(SETUP_SENTINEL_RE);
	const last = lines.findLast((line) => re.test(line.trim()));
	if (last === undefined) return undefined;
	return SENTINEL_FAIL_RE.test(last.trim()) ? "FAIL" : "OK";
}

/** The end of a pane's output, about `SETUP_OUTPUT_TAIL_CHARS`, cut at a line start when it can. */
export function setupOutputTail(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= SETUP_OUTPUT_TAIL_CHARS) return trimmed;
	const cut = trimmed.slice(trimmed.length - SETUP_OUTPUT_TAIL_CHARS);
	const nl = cut.indexOf("\n");
	return nl < 0 ? cut : cut.slice(nl + 1);
}
