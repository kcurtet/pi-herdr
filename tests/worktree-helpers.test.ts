/**
 * #59: the pure helpers behind a worktree launch (`src/intents/worktree.ts`) — proven against the real
 * git in a temporary repository, not only against the idealised `fakeGit` of tests/launch.test.ts
 * (`refs/remotes/origin/main\n`). Real git only here and in v1's cleanup tests.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HerdrToolsError } from "../src/errors.ts";
import { formatDuration } from "../src/intents/format.ts";
import { assertSetupLiteral, type Git, branchExists, conventionWorktreePathFor, defaultBranch, deleteBranch, findRepoRoot, launchSetup, lastSetupOutcome, SENTINEL_FAIL, SENTINEL_FAIL_RE, SETUP_OUTPUT_TAIL_CHARS, setupOutputTail, worktreesHome } from "../src/intents/worktree.ts";
import { gitRunner } from "../src/git.ts";

/** The real git behind the interface the launch uses. */
const realGit: Git = { run: (args, opts) => gitRunner(args, opts) };

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A git that never prompts for an identity. */
const GIT_ID = ["-c", "user.name=t59", "-c", "user.email=t59@example.com", "-c", "init.defaultBranch=main"];
function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...GIT_ID, "-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function tmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}
/** A repository with one commit on `main`. */
function repo(): string {
	const dir = tmpDir("herdr-helpers-repo-");
	git(dir, "init", "-q", "-b", "main");
	writeFileSync(join(dir, "README.md"), "x\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

describe("launch setup (pure)", () => {
	it("absent or \"auto\" → the lockfile's command by priority (pnpm over npm)", () => {
		const dir = tmpDir("herdr-helpers-setup-");
		expect(launchSetup(undefined, dir)).toEqual({ none: "no-lockfile" });
		writeFileSync(join(dir, "package-lock.json"), "{}");
		expect(launchSetup(undefined, dir)).toEqual({ command: "npm ci" });
		writeFileSync(join(dir, "pnpm-lock.yaml"), "");
		expect(launchSetup("auto", dir)).toEqual({ command: "pnpm install --frozen-lockfile" });
	});

	it("a literal → itself, trimmed", () => {
		const dir = repo();
		expect(launchSetup("  npm ci --ignore-scripts ", dir)).toEqual({ command: "npm ci --ignore-scripts" });
	});

	it("\"none\" → no setup, said", () => {
		const dir = repo();
		expect(launchSetup("none", dir)).toEqual({ none: "none" });
	});

	it("an empty setupCommand → a validation error that names the way out", () => {
		const dir = repo();
		expect(() => launchSetup("", dir)).toThrow(/^herdr-tools: herdr_launch setupCommand — vacío: usa "none" para desactivar el setup o da un comando real$/);
	});

	it("a literal the pane cannot certify → validation error (two lines, `;`, leading `#`, trailing connector)", () => {
		const dir = repo();
		const cases: [string, RegExp][] = [
			["npm ci\nnpm run build", /una sola línea/],
			["npm ci; echo ok", /lleva ";"/],
			["# npm ci", /empieza por "#"/],
			["npm ci &&", /termina en "&&"/],
			["npm ci |", /termina en "\|"/],
		];
		for (const [literal, why] of cases) {
			expect(() => launchSetup(literal, dir), JSON.stringify(literal)).toThrow(HerdrToolsError);
			expect(() => launchSetup(literal, dir), JSON.stringify(literal)).toThrow(why);
		}
		// A trailing `;` is dropped, not refused: `cmd ;` types fine once trimmed.
		expect(launchSetup("npm ci ;", dir)).toEqual({ command: "npm ci" });
	});

	it("a background `&` (NUT-183) → a validation error that names it and says why; `&&` stays a connector; a trailing `&` keeps the trailing-connector error", () => {
		// Typed as `npm ci & echo started && printf … OK`: the shell backgrounds npm ci and the sentinel prints without waiting for it.
		const call = (): string => assertSetupLiteral("npm ci & echo started", "herdr_launch");
		expect(call).toThrow(HerdrToolsError);
		expect(call).toThrow(/^herdr-tools: herdr_launch setupCommand "npm ci & echo started" — /);
		// Names the `&`, and says why: a background job cannot be certified.
		expect(call).toThrow(/"&"/);
		expect(call).toThrow(/segundo plano/);
		expect(call).toThrow(/certifica/);
		// `&&` is not a background `&`.
		expect(assertSetupLiteral("npm ci && npm run build", "herdr_launch")).toBe("npm ci && npm run build");
		// A line ENDING in `&` keeps today's message: the incomplete-command error, not the background one.
		expect(() => assertSetupLiteral("npm ci &", "herdr_launch")).toThrow(/termina en "&"/);
		expect(() => assertSetupLiteral("npm ci &", "herdr_launch")).not.toThrow(/segundo plano/);
	});

	it("a redirect's `&` is not a background one: `2>&1` and `&>` are accepted (a foreground redirect is certifiable); a background `&` beside a redirect is still refused", () => {
		expect(assertSetupLiteral("npm ci > setup.log 2>&1", "herdr_launch")).toBe("npm ci > setup.log 2>&1");
		expect(assertSetupLiteral("npm ci &> setup.log", "herdr_launch")).toBe("npm ci &> setup.log");
		expect(assertSetupLiteral("npm ci > setup.log 2>&1 && npm run build", "herdr_launch")).toBe("npm ci > setup.log 2>&1 && npm run build");
		// The redirect is stripped, never the whole line: the background `&` after it still counts.
		expect(() => assertSetupLiteral("npm ci > setup.log 2>&1 & echo started", "herdr_launch")).toThrow(/segundo plano/);
		// A trailing `&` after a redirect keeps the incomplete-command message.
		expect(() => assertSetupLiteral("npm ci > setup.log 2>&1 &", "herdr_launch")).toThrow(/termina en "&"/);
	});

	it("the LAST sentinel of the pane decides; the typed line's %s form never counts", () => {
		expect(lastSetupOutcome([])).toBeUndefined();
		expect(lastSetupOutcome(["❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL"])).toBeUndefined();
		expect(lastSetupOutcome(["__HERDR_SETUP_OK__", "__HERDR_SETUP_FAIL__"])).toBe("FAIL");
		expect(lastSetupOutcome(["__HERDR_SETUP_FAIL__", "  __HERDR_SETUP_OK__  "])).toBe("OK");
		expect(SENTINEL_FAIL_RE.test(SENTINEL_FAIL)).toBe(true);
		expect(SENTINEL_FAIL_RE.test("__HERDR_SETUP_OK__")).toBe(false);
		expect(SENTINEL_FAIL_RE.test("prefix __HERDR_SETUP_FAIL__")).toBe(false);
	});

	it("the output tail: under the cap → trimmed; over → its END, cut at a line start", () => {
		expect(setupOutputTail("  ok  \n")).toBe("ok");
		const lines = Array.from({ length: 300 }, (_, i) => `línea ${i} ${"y".repeat(50)}`);
		const tail = setupOutputTail(lines.join("\n"));
		const last = lines.at(-1) ?? "unreachable";
		expect(tail.length).toBeLessThanOrEqual(SETUP_OUTPUT_TAIL_CHARS);
		expect(tail.endsWith(last)).toBe(true);
		expect(tail.startsWith("línea ")).toBe(true);
		expect(tail).not.toContain(lines[0]);
	});

	it("the convention path nests under the repository's name", () => {
		expect(conventionWorktreePathFor("pi-herdr", "nyx")).toBe(join(worktreesHome(), "pi-herdr", "nyx"));
	});

	it("formatDuration: ms, seconds, minutes", () => {
		expect(formatDuration(250)).toBe("250 ms");
		expect(formatDuration(5_000)).toBe("5.0 s");
		expect(formatDuration(600_000)).toBe("10.0 min");
	});
});

describe("worktree helpers against real git", () => {
	it("findRepoRoot: outside a repo → undefined; in a repo → its toplevel and name; in a linked worktree → the main checkout's name", async () => {
		const outside = tmpDir("herdr-helpers-outside-");
		expect(await findRepoRoot(realGit, outside)).toBeUndefined();
		const main = repo();
		const repoName = main.split("/").at(-1) ?? "unreachable";
		expect(await findRepoRoot(realGit, main)).toEqual({ root: main, name: repoName, mainCheckout: main });
		mkdirSync(join(main, "sub"));
		expect(await findRepoRoot(realGit, join(main, "sub"))).toEqual({ root: main, name: repoName, mainCheckout: main });
		// A linked worktree: its toplevel is its own directory; its common dir is the main checkout's `.git`.
		// `git worktree add` refuses an existing directory: the one mkdtempSync made goes first.
		const linked = tmpDir("herdr-helpers-linked-");
		rmSync(linked, { recursive: true, force: true });
		git(main, "worktree", "add", "-q", "-b", "feat", linked, "main");
		expect(await findRepoRoot(realGit, linked)).toEqual({ root: linked, name: repoName, mainCheckout: main });
		expect(conventionWorktreePathFor((await findRepoRoot(realGit, linked))?.name ?? "?", "agent")).toBe(join(worktreesHome(), repoName, "agent"));
		git(main, "worktree", "remove", "--force", linked);
	});

	it("defaultBranch: no origin/HEAD → \"main\"; origin/HEAD → the branch it names", async () => {
		const dir = repo();
		expect(await defaultBranch(realGit, dir)).toBe("main");
		git(dir, "checkout", "-q", "-b", "develop");
		git(dir, "update-ref", "refs/remotes/origin/develop", "HEAD");
		git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
		expect(await defaultBranch(realGit, dir)).toBe("develop");
	});

	it("branchExists: false on a branch the repository lacks, true once it has it", async () => {
		const dir = repo();
		expect(await branchExists(realGit, dir, "feat")).toBe(false);
		git(dir, "checkout", "-q", "-b", "feat", "main");
		expect(await branchExists(realGit, dir, "feat")).toBe(true);
		expect(await branchExists(realGit, dir, "main")).toBe(true);
	});

	it("deleteBranch: a merged branch goes; an unmerged one stays, with git's reason (never -D)", async () => {
		const dir = repo();
		git(dir, "branch", "merged", "main");
		git(dir, "checkout", "-q", "-b", "feat", "main");
		git(dir, "commit", "-q", "--allow-empty", "-m", "unmerged work");
		git(dir, "checkout", "-q", "main");
		expect(await deleteBranch(realGit, dir, "merged")).toEqual({ deleted: true });
		expect(await branchExists(realGit, dir, "merged")).toBe(false);
		const refused = await deleteBranch(realGit, dir, "feat");
		expect(refused.deleted).toBe(false);
		if (refused.deleted) throw new Error("unreachable");
		expect(refused.reason).toMatch(/^error: the branch 'feat' is not fully merged/);
		expect(await branchExists(realGit, dir, "feat")).toBe(true);
	});
});
