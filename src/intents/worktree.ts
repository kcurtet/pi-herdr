/**
 * A launch inside a git repository (#59; spec D7): where the worktree lives, which
 * branch it is born from, what installs the dependency in it — and the line typed
 * into its pane to run that setup. Pure helpers behind the injectable `Git` interface
 * (tests never spawn git; the one production runner is v1's `gitRunner`). Everything
 * that talks to herdr goes through the transports.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { HerdrToolsError } from "../errors.ts";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** The local git calls a worktree launch needs: `rev-parse`, `symbolic-ref`, `show-ref` (R-59c); v1's `gitRunner` satisfies it. */
export interface Git {
	run(args: string[], opts: { cwd: string }): Promise<GitResult>;
}

/** Where herdr keeps the worktrees it creates: `~/.local/share/herdr/worktrees/<repo>/<name>` (the convention path). */
export function worktreesHome(): string {
	return join(homedir(), ".local", "share", "herdr", "worktrees");
}

export function worktreePathFor(repoRoot: string, name: string): string {
	return join(worktreesHome(), basename(repoRoot), name);
}

/** The repository that contains `cwd` (`git rev-parse --show-toplevel`), or undefined outside a repository. */
export async function repoRootOf(git: Git, cwd: string): Promise<string | undefined> {
	const top = await git.run(["rev-parse", "--show-toplevel"], { cwd });
	return top.code === 0 ? (top.stdout.trim().split("\n")[0] || undefined) : undefined;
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
 * connector (`&`, `|`, `\`), with a `;` inside or starting with `#` → error: the pane types ONE complete
 * line in the user's interactive shell, and only its END can be certified.
 */
export function assertSetupLiteral(raw: string, tool: string): string {
	const literal = raw.trim().replace(/(?:\s*;)+$/, "");
	if (/[\r\n]/.test(literal)) {
		throw HerdrToolsError.validation(`${tool} setupCommand`, "una sola línea, por favor (recibido con saltos): encadena con &&");
	}
	const quoted = JSON.stringify(raw);
	if (literal.startsWith("#")) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, 'empieza por "#": en el shell es un comentario y nada correría (moriría en el timeout de 10 min)');
	}
	if (literal.includes(";")) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, 'lleva ";": el sentinel solo certifica el último comando simple (npm ci; echo ok daría OK aunque npm ci fallara) — encadena con &&');
	}
	const open = literal.match(/(&&|\|\||[&|\\])$/)?.[1];
	if (open !== undefined) {
		throw HerdrToolsError.validation(`${tool} setupCommand ${quoted}`, `termina en "${open}": el comando queda incompleto y no se puede certificar su fin`);
	}
	return literal;
}

/** The setup's own timeout (spec: 10 min); herdr's control commands stay at 15 s. Injected, so tests use milliseconds (R-59d). */
export const SETUP_TIMEOUT_MS = 600_000;
/** Raw lines of the pane the wait searches and the error quotes (spec). */
export const SETUP_LINES = 40;
/** What the typed command prints last (spec §5.3): the shell's printf wraps it into the sentinel — never typed whole. */
const OUTCOME_OK = "OK";
const OUTCOME_FAIL = "FAIL";
/** The sentinel's final line, alone on its line: OK or FAIL, optional trailing whitespace. Rust regex (herdr's). */
export const SETUP_SENTINEL_RE = `^__HERDR_SETUP_(${OUTCOME_OK}|${OUTCOME_FAIL})__\\s*$`;
/** The same in JS, for the line herdr matched: a FAIL decides the setup. */
const SENTINEL_FAIL_RE = new RegExp(`^__HERDR_SETUP_${OUTCOME_FAIL}__\\s*$`);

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

/**
 * What a launch runs in the worktree before the agent starts: `"none"` → nothing; absent → what the
 * repository's lockfile says (nothing known → nothing); anything else → that one line.
 */
export function launchSetupCommand(setupCommand: string | undefined, repoRoot: string): string | undefined {
	if (setupCommand === undefined) return detectSetupCommand(repoRoot);
	const command = setupCommand.trim();
	if (command === "") {
		throw HerdrToolsError.validation("herdr_launch setupCommand", `vacío: usa "${SETUP_NONE}" para desactivar el setup o da un comando real`);
	}
	if (command === SETUP_NONE) return undefined;
	return assertSetupLiteral(setupCommand, "herdr_launch");
}

/** Shorter than a second reads as milliseconds; from a minute on, in minutes. */
export function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`;
	if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
	return `${(ms / 60_000).toFixed(1)} min`;
}
