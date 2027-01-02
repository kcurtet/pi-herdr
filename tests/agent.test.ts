import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "../src/client/herdr.ts";
import { withoutPrefix } from "../src/errors.ts";
import { agent, launchArgs, type AgentEnv } from "../src/intents/agent.ts";
import type { Git } from "../src/intents/worktree.ts";
import { fakeRegistry } from "./fake-model-registry.ts";
import { loadPresets, parsePreset, presetsDirFor, type Preset, userPresetsFile } from "../src/presets.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { sampleSnapshot, startFakeHerdr, withoutSession, type FakeHerdr } from "./fake-herdr.ts";

/** The shipped presets, as the extension finds them from its entry file. */
const PRESETS_DIR = presetsDirFor(join(import.meta.dirname, "..", "index.ts"));
const SHIPPED = (): Map<string, Preset> => loadPresets({ dir: PRESETS_DIR, userFile: "/nonexistent/presets.json" });
const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/u" };
/** NUT-171: the worker's process skills, in the order `presets/worker.json` lists them (the rig makes a skill dir per name). */
const PROCESS_SKILLS = ["test-driven-development", "verification-before-completion", "systematic-debugging"];
/** The reviewer's skills, in order. */
const REVIEW_SKILLS = ["code-review", "verification-before-completion"];

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Rig {
	run(args: Record<string, unknown>): ReturnType<typeof agent>;
	agentDir: string;
	/** Where the rig's copy of this extension lives: the child always carries it too. */
	selfExtension: string;
	/** NUT-187: where the preset's prompt text is written for the child (a temp dir). */
	promptsDir: string;
}

/** Not a git repository, wherever the cwd is: the worktree is refused the way a real repo-less cwd refuses it. */
function noRepo(): Git {
	return {
		run: async (args) =>
			args[0] === "rev-parse" && args[1] === "--show-toplevel" ? { code: 128, stdout: "", stderr: "fatal: not a git repository" } : { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` },
	};
}

/** Real git, as the launch runs it from `cwd`. */
function realGit(cwd: string): Git {
	return {
		run: async (args) => {
			const done = spawnSync("git", args, { cwd, encoding: "utf8" });
			return { code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
		},
	};
}

/** NUT-205: every shipped preset names its role, so the rig carries the fixture role files under its agent dir (`profiles/builder.md`, `reviewer.md`, `general.md`). */
function writeProfiles(agentDir: string): void {
	const dir = join(agentDir, "profiles");
	mkdirSync(dir, { recursive: true });
	for (const role of ["builder", "reviewer", "general"]) writeFileSync(join(dir, `${role}.md`), readFileSync(join(import.meta.dirname, "fixtures", "profiles", `${role}.md`)));
}
/** A user preset WITHOUT a role, as before NUT-205: the shipped ones all name one. */
const NO_ROLE: Preset = parsePreset({ description: "no role", extensions: ["pi-herdr"], skills: PROCESS_SKILLS, worktree: true, topology: "workspace", appendSystemPrompt: "You are a worker: no role." }, "mine");
/** The body of a fixture role file: its prompt. */
const roleBody = (role: string): string => readFileSync(join(import.meta.dirname, "fixtures", "profiles", `${role}.md`), "utf8").split("\n---\n").slice(1).join("\n---\n").trim();

/** A temporary agent dir per rig, with this extension present (the child carries it) and the names the presets list resolvable: an extension dir and a skill dir per name. */
function rig(server: FakeHerdr, names: { extensions?: string[]; skills?: string[] } = {}, git: Git = noRepo()): Rig {
	const base = mkdtempSync(join(tmpdir(), "herdr-agent-"));
	tmpDirs.push(base);
	const agentDir = join(base, "agent");
	const selfExtension = join(base, "self", "index.ts");
	mkdirSync(dirname(selfExtension), { recursive: true });
	writeFileSync(selfExtension, "// extension\n");
	for (const ext of names.extensions ?? []) {
		mkdirSync(join(agentDir, "extensions", ext), { recursive: true });
		writeFileSync(join(agentDir, "extensions", ext, "index.ts"), "// extension\n");
	}
	for (const skill of names.skills ?? []) {
		mkdirSync(join(agentDir, "skills", skill), { recursive: true });
		writeFileSync(join(agentDir, "skills", skill, "SKILL.md"), "---\nname: skill\n---\n");
	}
	writeProfiles(agentDir);
	// A user preset WITHOUT a role: the launch as before NUT-205 (NUT-171's rule is pinned on it).
	const userFile = userPresetsFile(agentDir);
	mkdirSync(dirname(userFile), { recursive: true });
	writeFileSync(userFile, JSON.stringify({ plain: { description: "no role", extensions: ["pi-herdr"], skills: PROCESS_SKILLS } }));
	const env = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const promptsDir = join(base, "prompts");
	const agentEnv: AgentEnv = { env, cwd: "/tmp", launches: new LaunchRegistry(), agentDir, selfExtension, git, presetsDir: PRESETS_DIR, promptsDir, modelRegistry: fakeRegistry() };
	return { run: (args) => agent(client, args, agentEnv), agentDir, selfExtension, promptsDir };
}

const methods = (): string[] => fake!.requests.map((r) => r.method);
/** The child's argv, as the fake recorded it at `agent.start`. */
const childArgs = (): string[] => withoutSession((fake!.requests.find((r) => r.method === "agent.start")?.params as { args: string[] }).args);
/** The `--skill` flag and path the child's argv carries for a skill of the rig's agent dir. */
const skill = (r: Rig, name: string): string[] => ["--skill", join(r.agentDir, "skills", name, "SKILL.md")];
/** The same for a list of skills, in order. */
const skills = (r: Rig, names: string[]): string[] => names.flatMap((name) => skill(r, name));
/** Every `--skill` path on an argv, in order. */
const skillPaths = (argv: string[]): string[] => argv.flatMap((a, i) => (a === "--skill" ? [argv[i + 1]] : []));
/** What an error says, without the prefix every error carries; fails the test when nothing is thrown. */
async function error(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (err) {
		return withoutPrefix(err);
	}
	throw new Error("expected an error");
}

describe("herdr_agent: the preset becomes the launch's argument object (#93)", () => {
	it("reviewer + task → the child carries the reviewer role (NUT-205): pi-herdr (and this extension), its two skills, the role's body as the prompt, its tools allowlist, thinking high, no context files; the preset's launch shape: no topology of its own, so the cwd decides (NUT-178) — nobody in the cwd → a tab of the launcher's workspace; the result is herdr_launch's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: REVIEW_SKILLS });
		const result = await r.run({ preset: "reviewer", task: "revisa src/x.ts", name: "rev", cwd: "/tmp" });
		expect(methods().slice(0, 6)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start", "agent.get", "agent.prompt"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "rev", workspace_id: "w1", focus: false });
		expect({ ...fake.requests[3]?.params, args: withoutSession(fake.requests[3]?.params.args as string[]) }).toEqual({
			name: "rev",
			kind: "pi",
			pane_id: result.paneId,
			args: ["--no-skills", ...skills(r, REVIEW_SKILLS), "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "--no-context-files", "--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "high", "--tools", "read,bash,herdr_*"],
			timeout_ms: 60_000,
		});
		// NUT-187: the prompt reaches the child as a file, verbatim — the ROLE's body, not a preset's (NUT-205).
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(roleBody("reviewer"));
		expect(result.profile).toBe("reviewer");
		expect(result).toMatchObject({ name: "rev", paneId: result.paneId, workspaceId: "w1", cwd: "/tmp", blocked: false });
		expect(result.text).toMatch(/^Launched rev in w1:p\d+ \(tab w1:t\d+ in workspace w1 · cwd \/tmp\)\. Profile reviewer applied \(thinking high; /);
	});

	// NUT-234: the preset is the role, not the placement — the cwd decides: in the builder's LINKED worktree, a tab of the builder's workspace.
	it("reviewer with the cwd of a live agent in a LINKED worktree → a tab of that agent's workspace: the preset carries no topology, so the launch opens one there, never a split", async () => {
		fake = await startFakeHerdr();
		const dir = mkdtempSync(join(tmpdir(), "herdr-agent-checkout-"));
		tmpDirs.push(dir);
		// A git that says the builder's cwd is a linked worktree of /repo/main.
		const git: Git = {
			run: async (args, opts) =>
				args[0] === "rev-parse" && args[1] === "--show-toplevel" && opts.cwd === dir
					? { code: 0, stdout: `${dir}\n`, stderr: "" }
					: args[0] === "rev-parse" && args[1] === "--path-format=absolute" && opts.cwd === dir
						? { code: 0, stdout: "/repo/main/.git\n", stderr: "" }
						: { code: 128, stdout: "", stderr: "" },
		};
		const r = rig(fake, { extensions: ["pi-herdr"], skills: REVIEW_SKILLS }, git);
		const sample = sampleSnapshot();
		const builderPane = { pane_id: "w9X:p1", terminal_id: "term_w9X:p1", workspace_id: "w9X", tab_id: "w9X:t1", focused: false, cwd: dir, agent: "pi", agent_status: "working" as const, revision: 3 };
		fake.setSnapshot({
			...sample,
			workspaces: [...sample.workspaces, { workspace_id: "w9X", number: 9, label: "nut-177", focused: false, pane_count: 1, tab_count: 1, active_tab_id: "w9X:t1", agent_status: "working" }],
			tabs: [...sample.tabs, { tab_id: "w9X:t1", workspace_id: "w9X", number: 1, label: "nut-177", focused: false, pane_count: 1, agent_status: "working" }],
			panes: [...sample.panes, builderPane],
			agents: [...sample.agents, { ...builderPane, name: "nut-177", interactive_ready: true, state_change_seq: 12 }],
		});
		const result = await r.run({ preset: "reviewer", task: "revisa src/x.ts", name: "rev", cwd: dir });
		expect(methods().slice(0, 4)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: dir, label: "rev", workspace_id: "w9X", focus: false });
		expect(result).toMatchObject({ name: "rev", tabId: "w9X:t2", workspaceId: "w9X", cwd: dir, inWorkspaceOf: { name: "nut-177", paneId: "w9X:p1" } });
		expect(result.text).toContain("tab w9X:t2 in workspace w9X (the builder's)");
	});

	it("worker (a worktree by default) with worktree: false → the call wins: a normal launch in cwd, no worktree, the builder's role (NUT-205) — --thinking low, its three process skills and no other, the role's body as the prompt", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		const result = await r.run({ preset: "worker", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false });
		expect(methods()).not.toContain("worktree.create");
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "wk", focus: false });
		expect(childArgs()).toEqual([
			"--no-skills",
			...skills(r, PROCESS_SKILLS),
			"--no-extensions",
			"-e",
			join(r.agentDir, "extensions", "pi-herdr", "index.ts"),
			"--no-context-files",
			"--append-system-prompt",
			join(r.promptsDir, `${result.paneId}.txt`),
			"--thinking",
			"low",
		]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(roleBody("builder"));
		expect(result.profile).toBe("builder");
		// NUT-171: the process skills, each once, and nothing else.
		expect(skillPaths(childArgs())).toEqual(PROCESS_SKILLS.map((n) => join(r.agentDir, "skills", n, "SKILL.md")));
		// The flag was given, so the launch says nothing about repos.
		expect(result.note).toBeUndefined();
		expect(result.text).toMatch(/^Launched wk in w\d+:p\d+ \(workspace w\d+ "wk" · tab w\d+:t\d+ · cwd \/tmp\)\. /);
	});

	it("worker without the flag, cwd inside a repository → the preset's worktree reaches the launch: a worktree of its own and the child started in it", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = mkdtempSync(join(tmpdir(), "herdr-agent-repo-"));
		tmpDirs.push(repo);
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS }, realGit(repo));
		await r.run({ preset: "worker", task: "hazlo", name: "wk", cwd: repo });
		expect(methods()).toContain("worktree.create");
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ name: "wk" });
	});

	it("worker without the flag, cwd outside a repo → the preset's worktree reaches the launch and its validation refuses it; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		expect(await error(() => r.run({ preset: "worker", task: "hazlo", cwd: "/tmp" }))).toMatch(/^herdr_agent worktree — .*/);
		expect(fake.requests).toEqual([]);
	});

	it("unknown preset → an error listing every available preset with its description; nothing is created, nothing is even asked of herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The rig's user file carries `plain` (a preset without a role): listed after the shipped ones.
		const listed = [...SHIPPED()].map(([name, preset]) => `  ${name} — ${preset.description}`).join("\n") + "\n  plain — no role";
		expect(await error(() => r.run({ preset: "boss", task: "t", cwd: "/tmp" }))).toBe(`herdr_agent preset "boss" — unknown; available:\n${listed}`);
		expect(fake.requests).toEqual([]);
	});

	it("no preset → a validation error before anything", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ task: "t", cwd: "/tmp" }))).toBe("herdr_agent preset — the preset name is required (received undefined)");
		expect(fake.requests).toEqual([]);
	});

	it("a timeout that is not a duration → the shared duration error, before anything", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ preset: "worker", task: "t", cwd: "/tmp", worktree: false, timeout: "later" }))).toBe('herdr_agent timeout — must be a duration: 30s, 45m or 2h (a lone integer is seconds); received "later"');
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_agent: skills without a role — the call's list is added to the preset's, never replaces it (NUT-171; on `plain`, a user preset without a role)", () => {
	// NUT-205: the shipped presets name their role, and with a role the call's list only narrows it (above); the union is the rule of a preset WITHOUT a role.
	it("plain + a skill the preset lacks → the child carries the preset's three first, then the call's, in that order", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: [...PROCESS_SKILLS, "typescript-clean-code"] });
		await r.run({ preset: "plain", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false, skills: ["typescript-clean-code"] });
		expect(skillPaths(childArgs())).toEqual([...PROCESS_SKILLS, "typescript-clean-code"].map((n) => join(r.agentDir, "skills", n, "SKILL.md")));
	});

	it("a name already in the preset is passed once: the preset's place is its place, the rest follow in the order given", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: [...PROCESS_SKILLS, "typescript-clean-code"] });
		await r.run({ preset: "plain", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false, skills: ["verification-before-completion", "typescript-clean-code", "test-driven-development"] });
		expect(skillPaths(childArgs())).toEqual([...PROCESS_SKILLS, "typescript-clean-code"].map((n) => join(r.agentDir, "skills", n, "SKILL.md")));
	});

	// The call's list is not resolved here: it travels in the launch's argument object and the launch refuses a bad one before anything is created — its own errors, as for herdr_launch.
	it("a skill nobody has → the launch's error naming it and what is available; nothing is created, nothing is asked of herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		expect(await error(() => r.run({ preset: "plain", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false, skills: ["zzz"] }))).toMatch(
			/^herdr_agent skills — "zzz" not found \(looked up in .*\/agent\/skills, \/home\/u\/\.agents\/skills\) — available: systematic-debugging, test-driven-development, verification-before-completion; or pass a path$/,
		);
		expect(fake.requests).toEqual([]);
	});

	it("a non-string entry → the launch's error, the union it received shown; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		expect(await error(() => r.run({ preset: "plain", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false, skills: [42] }))).toBe(
			'herdr_agent skills — must be true, false or a list of names (received ["test-driven-development","verification-before-completion","systematic-debugging",42])',
		);
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_agent: a role by name — the preset keeps the launch shape and yields to the profile (NUT-199)", () => {

	it("worker + builder, worktree: false → the preset's topology (a workspace of its own) stays; the argv is the profile's: thinking low, its three skills, pi-herdr, and the ROLE's body as the prompt — not the preset's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		const result = await r.run({ preset: "worker", profile: "builder", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false });
		expect(methods().slice(0, 4)).toEqual(["ping", "session.snapshot", "workspace.create", "agent.start"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "wk", focus: false });
		expect(childArgs()).toEqual(["--no-skills", ...skills(r, PROCESS_SKILLS), "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "--no-context-files", "--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "low"]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(roleBody("builder"));
		expect(result.profile).toBe("builder");
		expect(result.text).toMatch(/^Launched wk in w\d+:p\d+ \(workspace w\d+ "wk" · tab w\d+:t\d+ · cwd \/tmp\)\. Profile builder applied \(thinking low; /);
	});

	it("worker + builder without the flag, inside a repository → the preset's worktree stays: worktree.create, then the child started with the profile's flags", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const repo = mkdtempSync(join(tmpdir(), "herdr-agent-repo-"));
		tmpDirs.push(repo);
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS }, realGit(repo));
		await r.run({ preset: "worker", profile: "builder", task: "hazlo", name: "wk", cwd: repo });
		expect(methods()).toContain("worktree.create");
		expect(childArgs().slice(-2)).toEqual(["--thinking", "low"]);
	});

	it("worker + general → the preset yields everything it declares: nothing switched off, nothing injected, no preset prompt; thinking high, the body appended", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ preset: "worker", profile: "general", task: "lo que sea", name: "g", cwd: "/tmp", worktree: false });
		expect(childArgs()).toEqual(["--no-context-files", "--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "high"]);
		expect(result.text).toContain("Profile general applied (thinking high; skills all; extensions all).");
	});

	// NUT-171 is the rule WITHOUT a profile (the call's list is added to the preset's); with one, the profile is the base and the call's list only narrows it (NUT-196).
	it("worker + builder + a skill → it narrows the profile's; a name the profile does not carry is refused naming the profile's; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: [...PROCESS_SKILLS, "typescript-clean-code"] });
		await r.run({ preset: "worker", profile: "builder", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false, skills: ["systematic-debugging"] });
		expect(skillPaths(childArgs())).toEqual([join(r.agentDir, "skills", "systematic-debugging", "SKILL.md")]);
		expect(await error(() => r.run({ preset: "worker", profile: "builder", task: "hazlo", name: "wk2", cwd: "/tmp", worktree: false, skills: ["typescript-clean-code"] }))).toMatch(
			/^herdr_agent skills — "typescript-clean-code" is not in the builder profile's skills \(test-driven-development, verification-before-completion, systematic-debugging\): a list may only narrow the profile's$/,
		);
		expect(await error(() => r.run({ preset: "worker", profile: "boss", task: "t", cwd: "/tmp", worktree: false }))).toMatch(/^herdr_agent profile "boss" — unknown; available:\n  builder — /);
	});

	it("a blank profile → refused by the launch naming the empty name, as herdr_launch refuses it — never a silent launch without a role; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ preset: "worker", profile: "  ", task: "t", cwd: "/tmp", worktree: false }))).toBe('herdr_agent profile — a role name is expected (received "")');
		expect(fake.requests).toEqual([]);
	});

	it("launchArgs: with a profile the preset keeps the launch shape (worktree, topology, label, timeout, contextFiles) and yields skills, extensions and prompt; the call's `skills` travels as given", () => {
		const worker = { ...NO_ROLE, timeout: "1h" };
		const withProfile = launchArgs(worker, { task: "t", skills: ["code-review"] }, "/o", "builder");
		expect(withProfile).toEqual({ task: "t", taskRef: undefined, cwd: undefined, name: undefined, profile: "builder", skills: ["code-review"], contextFiles: false, topology: "workspace", worktree: true, timeout: "1h" });
		// Without a profile: as before (NUT-171) — the preset's lists and prompt travel.
		expect(launchArgs(worker, { task: "t", skills: ["code-review"] }, "/o", worker.profile)).toMatchObject({ skills: [...PROCESS_SKILLS, "code-review"], extensions: ["pi-herdr"], appendSystemPrompt: "You are a worker: no role." });
		expect(launchArgs(worker, { task: "t" }, "/o", worker.profile)).not.toHaveProperty("profile");
	});
});

describe("herdr_agent: a preset carries its role — the preset's `profile` is the default, the call's wins (NUT-205)", () => {
	/** The rig's user preset: the worker's launch shape, with a role and a prompt of its own. */
	function userPreset(r: Rig, preset: Record<string, unknown>): void {
		mkdirSync(dirname(userPresetsFile(r.agentDir)), { recursive: true });
		writeFileSync(userPresetsFile(r.agentDir), JSON.stringify({ mine: preset }));
	}

	it("launchArgs: the preset's `profile` is the launch's by default; with a role the preset yields skills, extensions and prompt, and its `model`/`thinking` travel to the launch to be checked against the role", () => {
		const mine = { ...SHIPPED().get("worker")!, profile: "builder", model: "p/m", thinking: "low" };
		// The shipped worker names the builder: the same role, by default.
		expect(launchArgs(SHIPPED().get("worker")!, { task: "t" }, "/o", SHIPPED().get("worker")!.profile)).toMatchObject({ profile: "builder", worktree: true, topology: "workspace" });
		expect(launchArgs(mine, { task: "t" }, "/o", mine.profile)).toMatchObject({ profile: "builder", model: "p/m", thinking: "low", worktree: true, topology: "workspace" });
		expect(launchArgs(mine, { task: "t" }, "/o", mine.profile).skills).toBeUndefined(); // the call gave none: the role's, as the launch reads them
		// The role's lists come from the role file, read by the launch: the preset's three do not travel.
		expect(launchArgs(mine, { task: "t" }, "/o", mine.profile).extensions).toBeUndefined();
		expect(launchArgs(mine, { task: "t" }, "/o", mine.profile)).not.toHaveProperty("appendSystemPrompt");
		// The call's role reaches `launchArgs` resolved (agent() picks the call's over the preset's).
		expect(launchArgs(mine, { task: "t" }, "/o", "reviewer")).toMatchObject({ profile: "reviewer" });
		// A preset without a role launches as before: no profile, its prompt its own.
		expect(launchArgs(NO_ROLE, { task: "t" }, "/o", NO_ROLE.profile)).not.toHaveProperty("profile");
	});

	it("a user preset with `profile: builder` → the argv is the role's: --thinking low, the builder's skills and extensions, the ROLE's body as the prompt — never the preset's; the preset's worktree and topology stay", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		userPreset(r, { description: "mine", profile: "builder", worktree: false, topology: "workspace", appendSystemPrompt: "MY PROMPT" });
		const result = await r.run({ preset: "mine", task: "t", name: "m", cwd: "/tmp" });
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "m", focus: false });
		expect(childArgs()).toEqual(["--no-skills", ...skills(r, PROCESS_SKILLS), "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "--no-context-files", "--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "low"]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(roleBody("builder"));
		expect(result.profile).toBe("builder");
	});

	it("the call's `profile` wins over the preset's; one equal to it is a no-op", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: [...REVIEW_SKILLS, ...PROCESS_SKILLS] });
		userPreset(r, { description: "mine", profile: "builder" });
		const other = await r.run({ preset: "mine", profile: "reviewer", task: "t", name: "a", cwd: "/tmp" });
		expect(other.profile).toBe("reviewer");
		expect(readFileSync(join(r.promptsDir, `${other.paneId}.txt`), "utf8")).toBe(roleBody("reviewer"));
		const same = await r.run({ preset: "mine", profile: "builder", task: "t", name: "b", cwd: "/tmp" });
		expect(same.profile).toBe("builder");
		expect(readFileSync(join(r.promptsDir, `${same.paneId}.txt`), "utf8")).toBe(roleBody("builder"));
	});

	it("an unknown role in a preset is refused naming the preset and listing the known roles — never a launch without a profile; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		userPreset(r, { description: "mine", profile: "boss" });
		expect(await error(() => r.run({ preset: "mine", task: "t", cwd: "/tmp" }))).toMatch(/^herdr_agent preset "mine" profile "boss" — unknown; available:\n  builder — .+\n  general — .+\n  reviewer — .+$/);
		// The call's role is the launch's to refuse, as on herdr_launch.
		userPreset(r, { description: "mine", profile: "builder" });
		expect(await error(() => r.run({ preset: "mine", task: "t", cwd: "/tmp", profile: "boss" }))).toMatch(/^herdr_agent profile "boss" — unknown; available:/);
		expect(fake.requests).toEqual([]);
	});

	// Ruling 3 of NUT-205: the role file is the one home of `thinking` — a preset's level may only equal the role's; a different one is refused as a call's is. Its `model` overrides the role's.
	it("a preset's `thinking` other than the role's is refused naming both; its `model` overrides the role's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		userPreset(r, { description: "mine", profile: "builder", thinking: "high" });
		expect(await error(() => r.run({ preset: "mine", task: "t", cwd: "/tmp" }))).toBe("herdr_agent thinking — \"high\" is not the builder profile's level (low): the profile fixes it; drop the param or pass \"low\"");
		expect(fake.requests).toEqual([]);
		userPreset(r, { description: "mine", profile: "builder", model: "p/m" });
		const result = await r.run({ preset: "mine", task: "t", name: "m", cwd: "/tmp" });
		expect(childArgs().slice(-4)).toEqual(["--model", "p/m", "--thinking", "low"]);
		expect(result.text).toContain("model p/m");
	});

	it("a preset without a role launches as today: its own prompt, no thinking flag", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		userPreset(r, { description: "mine", extensions: ["pi-herdr"], skills: PROCESS_SKILLS, appendSystemPrompt: "MY PROMPT" });
		const result = await r.run({ preset: "mine", task: "t", name: "m", cwd: "/tmp" });
		expect(childArgs().slice(-2)).toEqual(["--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`)]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe("MY PROMPT");
	});
});

describe("herdr_agent: the user's file, read on every call", () => {
	/** Writes the user's file in the rig's agent dir. */
	function userFile(rig: Rig, presets: Record<string, unknown>): string {
		const file = userPresetsFile(rig.agentDir);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(presets));
		return file;
	}

	it("a preset added in the file works on the next call, no reload", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: ["code-review"] });
		expect(await error(() => r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" }))).toMatch(/unknown; available:/);
		userFile(r, { mine: { skills: ["code-review"], topology: "pane" } });
		const mine = await r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" });
		expect(methods().slice(0, 4)).toEqual(["ping", "session.snapshot", "pane.split", "agent.start"]);
		// NUT-63: the preset says nothing about extensions → not a list: the launch's default applies, the injections are present.
		expect(childArgs()).toEqual(["--no-skills", "--skill", join(r.agentDir, "skills", "code-review", "SKILL.md"), "--no-extensions", "-e", r.selfExtension, "--no-context-files"]);
		expect(mine.paneId).toMatch(/^w1:p\d+$/);
	});

	it("a preset with `extensions: []` → the closed list owns the list: --no-extensions and nothing injected (D1, NUT-63)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"] });
		userFile(r, { mine: { extensions: [], topology: "pane" } });
		await r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" });
		expect(childArgs()).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
	});

	it("an entry with a shipped name replaces that preset whole", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		userFile(r, { reviewer: { extensions: [], worktree: true } });
		// The shipped reviewer's worktree false became true, and /tmp is no repo.
		expect(await error(() => r.run({ preset: "reviewer", task: "t", cwd: "/tmp" }))).toMatch(/^herdr_agent worktree — .*/);
	});

	it("a user preset that omits the topology gets the launch's default (NUT-178; a workspace of its own until then): a tab of the launcher's workspace", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		userFile(r, { mine: { description: "lo mío" } });
		await r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" });
		expect(methods().slice(0, 3)).toEqual(["ping", "session.snapshot", "tab.create"]);
	});

	it("the unknown-preset error lists the user's presets too, after the shipped ones", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		userFile(r, { mine: { description: "lo mío" } });
		expect(await error(() => r.run({ preset: "boss", task: "t", cwd: "/tmp" }))).toMatch(/\n  worker — .+\n  mine — lo mío$/);
	});

	it("a malformed file is an error naming it and the path inside — never a fallback to the shipped value", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: ["code-review"] });
		const file = userFile(r, { reviewer: { skills: "code-review" } });
		expect(await error(() => r.run({ preset: "reviewer", task: "t", cwd: "/tmp" }))).toBe(`${file}: reviewer.skills — must be true (inherit) or a list of names (received "code-review")`);
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_agent: scratch, and the two fields the launch is given (#93)", () => {
	it("scratch: a tab in this session's workspace, the `general` role (NUT-205) — the user's whole profile inherited, nothing switched off, the role's body appended, thinking high — no task → the agent starts idle", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ preset: "scratch", cwd: "/tmp" });
		expect(methods()).toEqual(["ping", "session.snapshot", "tab.create", "agent.start", "agent.get"]);
		expect(childArgs()).toEqual(["--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "high"]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(roleBody("general"));
		expect(result.profile).toBe("general");
		expect(result).toMatchObject({ name: "pi", tabId: expect.stringMatching(/^w1:t\d+$/), cwd: "/tmp", blocked: false });
		expect(result.text).toContain("No task");
	});

	it("launchArgs: the preset as defaults and the call on top; `$project` is the basename of the agent's cwd; a shipped preset's role is its profile and its lists and prompt do not travel (NUT-205)", () => {
		const presets = SHIPPED();
		const orchestrator = launchArgs(presets.get("orchestrator")!, { task: "t" }, "/home/u/dev/pi-herdr", "orchestrator");
		expect(orchestrator).toMatchObject({ topology: "workspace", worktree: false, label: "pi-herdr", profile: "orchestrator", contextFiles: false });
		expect(orchestrator).not.toHaveProperty("extensions");
		expect(orchestrator).not.toHaveProperty("appendSystemPrompt");
		expect(launchArgs(presets.get("orchestrator")!, { taskRef: "docs/x.md", cwd: "/home/u/dev/foo" }, "/elsewhere", "orchestrator")).toMatchObject({ task: undefined, taskRef: "docs/x.md", cwd: "/home/u/dev/foo", label: "foo" });
	});

	it("launchArgs: the preset's timeout travels to the launch, and the call's wins; a worker has no label", () => {
		const worker = { ...NO_ROLE, timeout: "2h" };
		expect(launchArgs(worker, { task: "t", name: "n" }, "/o", worker.profile)).toMatchObject({ name: "n", worktree: true, topology: "workspace", timeout: "2h" });
		expect(launchArgs(worker, { task: "t" }, "/o", worker.profile).label).toBeUndefined();
		expect(launchArgs(worker, { task: "t", timeout: "45m", worktree: false }, "/o", worker.profile)).toMatchObject({ timeout: "45m", worktree: false });
	});

	it("launchArgs: an omitted `extensions` is not a list — the launch's default applies; `[]` and a list travel as given", () => {
		expect(launchArgs(parsePreset({ description: "lo mío" }, "f"), { task: "t" }, "/o", undefined)).not.toHaveProperty("extensions");
		expect(launchArgs(parsePreset({ extensions: [] }, "f"), { task: "t" }, "/o", undefined).extensions).toEqual([]);
		expect(launchArgs(parsePreset({ extensions: ["pi-herdr"] }, "f"), { task: "t" }, "/o", undefined).extensions).toEqual(["pi-herdr"]);
	});

	it("launchArgs: scratch opens a tab, reads its context files and names the `general` role; nothing else of it travels", () => {
		expect(launchArgs(SHIPPED().get("scratch")!, {}, "/o", "general")).toMatchObject({ profile: "general", contextFiles: true, topology: "tab", worktree: false });
	});

	// NUT-171: the call's `skills` is added to the preset's, never replaces it — `worktree` and `timeout` keep winning. On presets WITHOUT a role (NUT-205: with one, the call's list narrows the role's).
	it("launchArgs: a preset that inherits skills (`true`) plus a list stays `true`: everything installed already includes the named ones", () => {
		expect(launchArgs(parsePreset({ skills: true }, "mine"), { skills: ["code-review"] }, "/o", undefined).skills).toBe(true);
	});

	it("launchArgs: a preset with a list plus the call's list → the preset's first, the call's after, none twice; without the call's, the preset's as given", () => {
		const worker = NO_ROLE;
		expect(launchArgs(worker, { skills: ["verification-before-completion", "typescript-clean-code"] }, "/o", worker.profile).skills).toEqual([...PROCESS_SKILLS, "typescript-clean-code"]);
		expect(launchArgs(worker, {}, "/o", worker.profile).skills).toEqual(PROCESS_SKILLS);
	});

	// NUT-177: the malformed-create undo signs its rollback with the calling tool too, like the setup's and the start's (#93).
	it("a creation that answers malformed → the rollback's error is signed `herdr_agent`, never `herdr_launch`", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: PROCESS_SKILLS });
		fake.after("workspace.create", (_req, reply) => ({ result: { type: "workspace_created", workspace: (reply as unknown as { result: { workspace: Record<string, unknown> } }).result.workspace } }));
		await expect(r.run({ preset: "worker", task: "x", name: "wk", cwd: "/tmp", worktree: false })).rejects.toThrow(/^herdr-tools: herdr_agent rollback \(workspace w\d+ · wk\) — herdr workspace\.create — malformed reply \(expected workspace_created\.workspace \+ tab \+ root_pane\): .*; workspace w\d+ · wk closed$/);
		expect(methods()).not.toContain("agent.start");
	});
});
