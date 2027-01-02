import { afterEach, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { withoutPrefix } from "../src/errors.ts";
import { launch, type LaunchEnv } from "../src/intents/launch.ts";
import type { Git } from "../src/intents/worktree.ts";
import { buildPiArgs, type PiArgsContext } from "../src/piargs.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { startFakeHerdr, withoutSession, type FakeHerdr } from "./fake-herdr.ts";
import { fakeRegistry } from "./fake-model-registry.ts";

/** NUT-199: a role is launched by name — `profile` reads `profiles/<role>.md` under the agent directory and composes what it declares. */
const FIXTURES = join(import.meta.dirname, "fixtures", "profiles");
/** The skills and extensions the fixture roles name, made resolvable in the rig's agent dir. */
const SKILLS = ["test-driven-development", "verification-before-completion", "systematic-debugging", "code-review"];
const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/u" };

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Rig {
	run(args: Record<string, unknown>): ReturnType<typeof launch>;
	agentDir: string;
	promptsDir: string;
}

/** Not a git repository, wherever the cwd is. */
function noRepo(): Git {
	return {
		run: async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" }),
	};
}

/** A temporary agent dir per rig: the fixture role files under `profiles/` (unless `profiles` says otherwise), a skill dir and an extension dir per name. */
function rig(server: FakeHerdr, opts: { profiles?: boolean } = {}): Rig {
	const base = mkdtempSync(join(tmpdir(), "herdr-launch-profile-"));
	tmpDirs.push(base);
	const agentDir = join(base, "agent");
	const selfExtension = join(base, "self", "index.ts");
	mkdirSync(dirname(selfExtension), { recursive: true });
	writeFileSync(selfExtension, "// extension\n");
	if (opts.profiles !== false) cpSync(FIXTURES, join(agentDir, "profiles"), { recursive: true });
	for (const skill of SKILLS) {
		mkdirSync(join(agentDir, "skills", skill), { recursive: true });
		writeFileSync(join(agentDir, "skills", skill, "SKILL.md"), "---\nname: skill\n---\n");
	}
	mkdirSync(join(agentDir, "extensions", "pi-herdr"), { recursive: true });
	writeFileSync(join(agentDir, "extensions", "pi-herdr", "index.ts"), "// extension\n");
	const env = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const promptsDir = join(base, "prompts");
	const launchEnv: LaunchEnv = { env, cwd: "/tmp", launches: new LaunchRegistry(), agentDir, selfExtension, git: noRepo(), promptsDir, modelRegistry: fakeRegistry() };
	return { run: (args) => launch(client, args, launchEnv, { tool: "herdr_launch" }), agentDir, promptsDir };
}

/** Writes a role file in the rig's profiles dir. */
function roleFile(r: Rig, name: string, text: string): string {
	const file = join(r.agentDir, "profiles", `${name}.md`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	return file;
}

const methods = (): string[] => fake!.requests.map((r) => r.method);
/** The child's argv of the LAST launch, as the fake recorded it at `agent.start`. */
const childArgs = (): string[] => {
	const starts = fake!.requests.filter((r) => r.method === "agent.start");
	return withoutSession((starts[starts.length - 1]?.params as { args: string[] }).args);
};
const skill = (r: Rig, name: string): string[] => ["--skill", join(r.agentDir, "skills", name, "SKILL.md")];
const body = (name: string): string => readFileSync(join(FIXTURES, `${name}.md`), "utf8").split("\n---\n").slice(1).join("\n---\n").trim();
/** What an error says, without the prefix; fails the test when nothing is thrown. */
async function error(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (err) {
		return withoutPrefix(err);
	}
	throw new Error("expected an error");
}

describe("herdr_launch: a role by name — the profile composes the child's argv (NUT-199)", () => {
	it("builder → --thinking low, its three skills, its extension, and the body as the appended system prompt (through the prompt file); the text says the profile was applied", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ profile: "builder", task: "hazlo", name: "b", cwd: "/tmp" });
		expect(childArgs()).toEqual([
			"--no-skills",
			...skill(r, "test-driven-development"),
			...skill(r, "verification-before-completion"),
			...skill(r, "systematic-debugging"),
			"--no-extensions",
			"-e",
			join(r.agentDir, "extensions", "pi-herdr", "index.ts"),
			"--no-context-files",
			"--append-system-prompt",
			join(r.promptsDir, `${result.paneId}.txt`),
			"--thinking",
			"low",
		]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(body("builder"));
		expect(result.profile).toBe("builder");
		expect(result.text).toMatch(/^Launched b in w1:p\d+ \(tab w1:t\d+ in workspace w1 · cwd \/tmp\)\. Profile builder applied \(thinking low; skills test-driven-development, verification-before-completion, systematic-debugging; extensions pi-herdr\)\. /);
	});

	it("reviewer → its allowlist as --tools read,bash,herdr_*, its skills in the file's order, thinking high", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ profile: "reviewer", task: "revisa", name: "rev", cwd: "/tmp" });
		expect(childArgs()).toEqual([
			"--no-skills",
			...skill(r, "code-review"),
			...skill(r, "verification-before-completion"),
			"--no-extensions",
			"-e",
			join(r.agentDir, "extensions", "pi-herdr", "index.ts"),
			"--no-context-files",
			"--append-system-prompt",
			join(r.promptsDir, `${result.paneId}.txt`),
			"--thinking",
			"high",
			"--tools",
			"read,bash,herdr_*",
		]);
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(body("reviewer"));
		expect(result.text).toContain("Profile reviewer applied (thinking high; skills code-review, verification-before-completion; extensions pi-herdr; tools read, bash, herdr_*).");
	});

	it("general (skills: all, extensions: all, every tool) → nothing switched off, nothing injected, no --tools; its body appended; the child inherits this extension, so it gets the trailer", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ profile: "general", task: "lo que sea", name: "g", cwd: "/tmp" });
		expect(childArgs()).toEqual(["--no-context-files", "--append-system-prompt", join(r.promptsDir, `${result.paneId}.txt`), "--thinking", "high"]);
		expect(fake.requests.find((q) => q.method === "agent.prompt")?.params).toMatchObject({ text: expect.stringContaining("[herdr] Orchestrator:") });
		expect(result.text).toContain("Profile general applied (thinking high; skills all; extensions all).");
	});

	it("a role file with model: p/m → the argv carries it; a model on the call wins", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		roleFile(r, "pinned", "---\nname: pinned\ndescription: pins a model\nthinking: medium\nmodel: p/m\n---\nPinned.\n");
		await r.run({ profile: "pinned", task: "t", name: "p1", cwd: "/tmp" });
		expect(childArgs().slice(-6)).toEqual(["--append-system-prompt", expect.stringMatching(/\.txt$/), "--model", "p/m", "--thinking", "medium"]);
		await r.run({ profile: "pinned", task: "t", name: "p2", cwd: "/tmp", model: "q/n" });
		expect(childArgs().slice(-4)).toEqual(["--model", "q/n", "--thinking", "medium"]);
	});

	// NUT-48: the role's `model` takes the same check as the call's, naming the role file.
	it("a role file with a model pi does not know → refused naming the role file and the known models; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const file = roleFile(r, "lost", "---\nname: lost\ndescription: pins a model pi does not know\nthinking: medium\nmodel: nope/xyz\n---\nLost.\n");
		expect(await error(() => r.run({ profile: "lost", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${file} — model nope/xyz is not known to pi: unknown provider "nope" (known: acme/one, acme/two, other/two, p/m, q/n) — nothing was launched`);
		expect(methods()).toEqual([]);
	});

	it("the call's skills narrow the profile's (its order kept); a name the profile does not carry is refused naming the profile's — the same for extensions and tools; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ profile: "builder", task: "t", name: "n1", cwd: "/tmp", skills: ["systematic-debugging", "test-driven-development"] });
		expect(childArgs().slice(0, 6)).toEqual(["--no-skills", ...skill(r, "test-driven-development"), ...skill(r, "systematic-debugging"), "--no-extensions"]);
		expect(await error(() => r.run({ profile: "builder", task: "t", name: "n2", cwd: "/tmp", skills: ["zzz"] }))).toBe(
			'herdr_launch skills — "zzz" is not in the builder profile\'s skills (test-driven-development, verification-before-completion, systematic-debugging): a list may only narrow the profile\'s',
		);
		expect(await error(() => r.run({ profile: "builder", task: "t", name: "n3", cwd: "/tmp", extensions: ["pi-monitor"] }))).toBe("herdr_launch extensions — \"pi-monitor\" is not in the builder profile's extensions (pi-herdr): a list may only narrow the profile's");
		expect(await error(() => r.run({ profile: "reviewer", task: "t", name: "n4", cwd: "/tmp", tools: ["edit"] }))).toBe('herdr_launch tools — "edit" is not in the reviewer profile\'s tools (read, bash, herdr_*): a list may only narrow the profile\'s');
		expect(await error(() => r.run({ profile: "builder", task: "t", name: "n5", cwd: "/tmp", skills: true }))).toBe("herdr_launch skills — with a profile, a list of names that narrows the profile's (received true)");
		expect(methods().filter((m) => m === "agent.start")).toHaveLength(1);
		// The reviewer's allowlist narrows to the call's, in the profile's order.
		await r.run({ profile: "reviewer", task: "t", name: "n6", cwd: "/tmp", tools: ["herdr_*", "read"] });
		expect(childArgs().slice(-2)).toEqual(["--tools", "read,herdr_*"]);
	});

	it("thinking: equal is a no-op, different is refused naming the profile's level; a tier does not apply with a profile", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ profile: "builder", task: "t", name: "b", cwd: "/tmp", thinking: "low" });
		expect(childArgs().slice(-2)).toEqual(["--thinking", "low"]);
		expect(await error(() => r.run({ profile: "builder", task: "t", name: "b2", cwd: "/tmp", thinking: "high" }))).toBe('herdr_launch thinking — "high" is not the builder profile\'s level (low): the profile fixes it; drop the param or pass "low"');
		expect(await error(() => r.run({ profile: "builder", task: "t", name: "b3", cwd: "/tmp", tier: "fast" }))).toBe("herdr_launch tier — with a profile the level is the profile's (builder: low); drop the param");
		expect(methods().filter((m) => m === "agent.start")).toHaveLength(1);
	});

	it("an explicit appendSystemPrompt goes after the body, in the one prompt file", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ profile: "builder", task: "t", name: "b", cwd: "/tmp", appendSystemPrompt: "More rules." });
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(`${body("builder")}\n\nMore rules.`);
	});

	it("an explicit appendSystemPrompt that is an existing file (pi reads a path as the file's content) → the file's TEXT goes after the body, in the one prompt file", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-launch-profile-cwd-"));
		tmpDirs.push(dir);
		writeFileSync(join(dir, "more.md"), "More rules.\n- rule one\n");
		// Relative: judged from the child's cwd, as pi judges it.
		const result = await r.run({ profile: "builder", task: "t", name: "b", cwd: dir, appendSystemPrompt: "more.md" });
		expect(readFileSync(join(r.promptsDir, `${result.paneId}.txt`), "utf8")).toBe(`${body("builder")}\n\nMore rules.\n- rule one`);
	});

	it("a 65 KiB file with a role → refused with the call's label, naming the path; nothing reaches herdr (NUT-247)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-launch-profile-prompt-"));
		tmpDirs.push(dir);
		const big = join(dir, "big.md");
		writeFileSync(big, Buffer.alloc(65 * 1024, 0x78));
		await expect(r.run({ profile: "builder", task: "t", name: "b", cwd: dir, appendSystemPrompt: "big.md" })).rejects.toThrow(
			/^herdr-tools: herdr_launch appendSystemPrompt — `.*big\.md` is 65 KiB; the limit is 64 KiB — pass the essentials in the prompt$/,
		);
		expect(methods()).toEqual([]);
	});

	it("the role files are read on every call: an edit between two calls is seen by the second", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ profile: "builder", task: "t", name: "b1", cwd: "/tmp" });
		expect(childArgs().slice(-2)).toEqual(["--thinking", "low"]);
		roleFile(r, "builder", "---\nname: builder\ndescription: builds\nthinking: high\nskills: [code-review]\nextensions: [pi-herdr]\n---\nEdited body.\n");
		const second = await r.run({ profile: "builder", task: "t", name: "b2", cwd: "/tmp" });
		expect(childArgs()).toEqual(["--no-skills", ...skill(r, "code-review"), "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "--no-context-files", "--append-system-prompt", join(r.promptsDir, `${second.paneId}.txt`), "--thinking", "high"]);
		expect(readFileSync(join(r.promptsDir, `${second.paneId}.txt`), "utf8")).toBe("Edited body.");
	});

	it("without a profile nothing changes — and `tools` alone is pi's --tools", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { profiles: false });
		const result = await r.run({ task: "t", name: "x", cwd: "/tmp", tools: ["read", "bash"] });
		expect(childArgs()).toEqual(["--no-skills", "--no-extensions", "-e", join(r.agentDir, "..", "self", "index.ts"), "--no-context-files", "--tools", "read,bash"]);
		expect(result).not.toHaveProperty("profile");
		expect(result.text).not.toMatch(/Profile /);
	});

	it("profile with kind ≠ pi is a pi flag: refused like the others", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ profile: "builder", kind: "claude", task: "t", cwd: "/tmp" }))).toMatch(/^herdr_launch profile — only apply to kind "pi"/);
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_launch: a profile that cannot be read is a refusal naming the file and the cause — never a launch without it", () => {
	it("no profiles directory → the path, the layout and the install command", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { profiles: false });
		expect(await error(() => r.run({ profile: "builder", task: "t", cwd: "/tmp" }))).toBe(
			`herdr_launch profile — ${join(r.agentDir, "profiles")} does not exist — the role files are the harness's, one per role under the agent directory (<role>.md, YAML front matter + the role's prompt); update the harness: git -C ${r.agentDir} pull (a machine without it: git clone git@github.com:kcurtet/agent-home.git ${r.agentDir}, into an empty directory)`,
		);
		expect(fake.requests).toEqual([]);
	});

	it("an unknown role → the known ones with their descriptions", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ profile: "worker", task: "t", cwd: "/tmp" }))).toMatch(/^herdr_launch profile "worker" — unknown; available:\n  builder — .+\n  general — .+\n  reviewer — .+$/);
		expect(fake.requests).toEqual([]);
	});

	it("a file without front matter, an unknown key, a missing thinking, a role named twice", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = join(r.agentDir, "profiles");
		const refusal = `${dir}/plain.md:1 — no front matter: the file does not start with a \`---\` line`;
		roleFile(r, "plain", "Just text, no front matter.\n");
		expect(await error(() => r.run({ profile: "plain", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${refusal}`);
		roleFile(r, "plain", "---\nname: plain\ndescription: d\nthinking: low\ntier: fast\n---\n");
		roleFile(r, "plain", "---\nname: plain\ndescription: d\nthinking: low\ntier: fast\n---\n");
		expect(await error(() => r.run({ profile: "plain", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${dir}/plain.md:5 — unknown key "tier" (valid: name, description, thinking, skills, extensions, tools, model)`);
		roleFile(r, "plain", "---\nname: plain\ndescription: d\n---\n");
		expect(await error(() => r.run({ profile: "plain", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${dir}/plain.md — thinking is missing (required: off, minimal, low, medium, high, xhigh, max)`);
		roleFile(r, "plain", "---\nname: plain\ndescription: d\nthinking: low\nname: other\n---\n");
		expect(await error(() => r.run({ profile: "plain", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${dir}/plain.md:5 — name given twice: a role is named once`);
		// Every file is read on every call: a malformed one refuses any role asked while it sits there — the known ones cannot be listed otherwise.
		roleFile(r, "plain", "Just text, no front matter.\n");
		expect(await error(() => r.run({ profile: "builder", task: "t", cwd: "/tmp" }))).toBe(`herdr_launch profile — ${refusal}`);
		expect(fake.requests).toEqual([]);
	});

	it("every refusal above is the tool's: herdr_agent signs the same errors with its own name", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { profiles: false });
		fake.requests.length = 0;
		const client = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		const launchEnv: LaunchEnv = { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", launches: new LaunchRegistry(), agentDir: r.agentDir, selfExtension: join(r.agentDir, "..", "self", "index.ts"), git: noRepo(), promptsDir: r.promptsDir };
		expect(await error(() => launch(client, { profile: "builder", task: "t", cwd: "/tmp" }, launchEnv, { tool: "herdr_agent" }))).toMatch(/^herdr_agent profile — .* does not exist — /);
	});
});

describe("buildPiArgs: tools", () => {
	const ctx: PiArgsContext = { agentDir: "/nonexistent", selfExtension: "/nonexistent/index.ts", tool: "herdr_launch" };
	const tiers = { frontier: {}, standard: {}, fast: {} };

	it("a list → --tools a,b after the thinking; absent → nothing", () => {
		expect(buildPiArgs({ skills: false, extensions: false, contextFiles: false, tools: ["read", "bash", "herdr_*"], tiers }, ctx).args).toEqual(["--no-skills", "--no-extensions", "--no-context-files", "--tools", "read,bash,herdr_*"]);
		expect(buildPiArgs({ skills: false, extensions: false, contextFiles: false, tiers }, ctx).args).not.toContain("--tools");
	});

	it("a bad shape → the error naming what is accepted", () => {
		expect(() => buildPiArgs({ skills: false, extensions: false, contextFiles: false, tools: "read", tiers }, ctx)).toThrow(/^herdr-tools: herdr_launch tools — must be a non-empty list of names \(received "read"\)$/);
		expect(() => buildPiArgs({ skills: false, extensions: false, contextFiles: false, tools: [], tiers }, ctx)).toThrow(/must be a non-empty list of names/);
	});
});
