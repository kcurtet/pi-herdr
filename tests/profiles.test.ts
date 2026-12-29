import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutPrefix } from "../src/errors.ts";
import { composeProfile, INHERIT_ALL, loadProfiles, parseRoleFile, PROFILE_KEYS, profilesDirFor, readProfile, resolveProfile, type RoleProfile } from "../src/profiles.ts";

/** The fixture role files, shaped like the spec's table (NUT-196, decision 2): builder, reviewer, general. */
const FIXTURES = join(import.meta.dirname, "fixtures", "profiles");
const fixture = (name: string): string => join(FIXTURES, `${name}.md`);

/** What an error says, without the prefix; fails the test when nothing is thrown. */
function error(run: () => unknown): string {
	try {
		run();
	} catch (err) {
		return withoutPrefix(err);
	}
	throw new Error("expected an error");
}

const BODY = "You are the role.\nIts rules follow.\n";

describe("parseRoleFile: keys, lists as sequences or comma strings, `all`, the body", () => {
	it("the fixtures parse: every key known, the levels and tools of the spec's table", () => {
		const profiles = loadProfiles(FIXTURES);
		expect([...profiles.keys()]).toEqual(["builder", "general", "reviewer"]);
		expect(profiles.get("builder")).toEqual({
			name: "builder",
			description: "Builds one ticket in its worktree, with every tool, at low thinking.",
			thinking: "low",
			skills: ["test-driven-development", "verification-before-completion", "systematic-debugging"],
			extensions: ["pi-herdr"],
			body: "You are a builder: you build the brief you were given, in your worktree, and nothing else. When the brief leaves a decision open, ask your orchestrator instead of guessing.",
		});
		// The reviewer: a block sequence for its skills, a comma string for its extensions, an allowlist of tools.
		expect(profiles.get("reviewer")).toMatchObject({ thinking: "high", skills: ["code-review", "verification-before-completion"], extensions: ["pi-herdr"], tools: ["read", "bash", "herdr_*"] });
		// The general role: `all` inherits the user's profile; every tool (no `tools` key).
		expect(profiles.get("general")).toMatchObject({ thinking: "high", skills: INHERIT_ALL, extensions: INHERIT_ALL });
		expect(profiles.get("general")).not.toHaveProperty("tools");
		expect(profiles.get("general")?.body).toBe("You are general: you take the task as written and do whatever it takes.");
	});

	it("a list as a flow sequence, a block sequence (indented or not) or a comma string; quotes come off; a comment is a line or a tail; the empty list", () => {
		const text = [
			"---",
			"# the role's keys",
			"name: scout",
			"description: 'Reads the code for the others: low thinking' # a tail comment",
			"thinking: low",
			"skills:",
			"  - a",
			"  - b",
			"extensions:",
			"- x",
			"- y",
			"tools: read, bash, herdr_*",
			"model: p/m",
			"---",
			...BODY.trimEnd().split("\n"),
			"",
		].join("\n");
		expect(parseRoleFile(text, "/p/scout.md")).toEqual({
			name: "scout",
			description: "Reads the code for the others: low thinking",
			thinking: "low",
			skills: ["a", "b"],
			extensions: ["x", "y"],
			tools: ["read", "bash", "herdr_*"],
			model: "p/m",
			body: BODY.trimEnd(),
		});
		expect(parseRoleFile("---\nname: a\ndescription: d\nthinking: high\nskills: []\nextensions: [\"q, r\", s]\n---\nPrompt.\n", "/p/a.md")).toMatchObject({ skills: [], extensions: ["q, r", "s"], body: "Prompt." });
		// An apostrophe inside a name is a character, not the start of a quoted item.
		expect(parseRoleFile("---\nname: a\ndescription: d\nthinking: high\nskills: [code-review, o'brien, d'artagnan]\n---\nPrompt.\n", "/p/a.md").skills).toEqual(["code-review", "o'brien", "d'artagnan"]);
	});

	it("the minimal file: a thinking level and a body — no name, no description, no lists", () => {
		expect(parseRoleFile("---\nthinking: off\n---\nPrompt.\n", "/p/min.md")).toEqual({ name: "min", description: "", thinking: "off", skills: [], extensions: [], body: "Prompt." });
	});

	it("the body keeps its blank lines and its indentation; the blank lines around it go", () => {
		expect(parseRoleFile("---\nthinking: high\n---\n\nLine one.\n\n  indented\n\n", "/p/b.md").body).toBe("Line one.\n\n  indented");
	});
});

describe("parseRoleFile: refusals naming the file and the line", () => {
	it("an empty body — the role's prompt is expected below the second ---", () => {
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\nthinking: low\n---\n", "/p/x.md"))).toBe("/p/x.md:6 — the body is empty: the role's prompt is expected below the second ---");
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\nthinking: low\n---\n\n  \n", "/p/x.md"))).toBe("/p/x.md:6 — the body is empty: the role's prompt is expected below the second ---");
	});

	it("no front matter", () => {
		expect(error(() => parseRoleFile("thinking: high\n", "/p/x.md"))).toBe("/p/x.md:1 — no front matter: the file does not start with a `---` line");
		expect(error(() => parseRoleFile("", "/p/x.md"))).toBe("/p/x.md:1 — no front matter: the file does not start with a `---` line");
	});

	it("front matter not closed", () => {
		expect(error(() => parseRoleFile("---\nthinking: high\nbody\n", "/p/x.md"))).toBe("/p/x.md — the front matter is not closed: the second `---` line is missing");
	});

	it("an unknown key", () => {
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\nthinking: low\ntier: fast\n---\n", "/p/x.md"))).toBe(`/p/x.md:5 — unknown key "tier" (valid: ${PROFILE_KEYS.join(", ")})`);
	});

	it("a key given twice — a role named twice", () => {
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\nthinking: high\nname: y\n---\n", "/p/x.md"))).toBe("/p/x.md:5 — name given twice: a role is named once");
		expect(error(() => parseRoleFile("---\nthinking: high\nthinking: low\n---\n", "/p/x.md"))).toBe("/p/x.md:3 — thinking given twice: a role is named once");
	});

	it("a missing thinking, or one outside pi's levels", () => {
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\n---\n", "/p/x.md"))).toBe("/p/x.md — thinking is missing (required: off, minimal, low, medium, high, xhigh, max)");
		expect(error(() => parseRoleFile("---\nname: x\nthinking: usually\n---\n", "/p/x.md"))).toBe('/p/x.md:3 — thinking "usually" is not a level (valid: off, minimal, low, medium, high, xhigh, max)');
	});

	it("a list key whose value is not a list: a boolean, a number, a mapping, a `[` that never closes — refused at the line, never a one-word list", () => {
		const file = (value: string): string => `---\nname: x\ndescription: d\nthinking: low\nskills: ${value}\n---\nPrompt.\n`;
		const why = (value: string): string => `/p/x.md:5 — skills "${value}": a list was expected (skills: a, b or skills: [a, b])`;
		expect(error(() => parseRoleFile(file("true"), "/p/x.md"))).toBe(why("true"));
		expect(error(() => parseRoleFile(file("false"), "/p/x.md"))).toBe(why("false"));
		expect(error(() => parseRoleFile(file("42"), "/p/x.md"))).toBe(why("42"));
		expect(error(() => parseRoleFile(file("{a: b}"), "/p/x.md"))).toBe(why("{a: b}"));
		expect(error(() => parseRoleFile(file("[a, b"), "/p/x.md"))).toBe(why("[a, b"));
		expect(error(() => parseRoleFile("---\nname: x\ndescription: d\nthinking: low\ntools: true\n---\nPrompt.\n", "/p/x.md"))).toBe('/p/x.md:5 — tools "true": a list was expected (tools: a, b or tools: [a, b])');
		// One name, or several, as a comma string: a list all the same.
		expect(parseRoleFile(file("a"), "/p/x.md").skills).toEqual(["a"]);
		expect(parseRoleFile(file("a, b"), "/p/x.md").skills).toEqual(["a", "b"]);
	});

	it("a name that is not the file's", () => {
		expect(error(() => parseRoleFile("---\nname: builder\nthinking: low\n---\n", "/p/worker.md"))).toBe("/p/worker.md:2 — name \"builder\": a role is named by its file, here \"worker\"");
	});

	it("a string key without a value, a list item outside a list, a line that is not a key, `all` for tools", () => {
		expect(error(() => parseRoleFile("---\nname:\nthinking: low\n---\nPrompt.\n", "/p/x.md"))).toBe("/p/x.md:2 — name: a value is expected");
		expect(error(() => parseRoleFile("---\nthinking: low\n- a\n---\nPrompt.\n", "/p/x.md"))).toBe("/p/x.md:3 — a list item outside a list");
		expect(error(() => parseRoleFile("---\nthinking: low\nskills = [a]\n---\nPrompt.\n", "/p/x.md"))).toBe('/p/x.md:3 — not understood: "skills = [a]"');
		expect(error(() => parseRoleFile("---\nthinking: low\ntools: all\n---\nPrompt.\n", "/p/x.md"))).toBe('/p/x.md:3 — tools "all": omit the key for every tool');
		expect(error(() => parseRoleFile("---\nthinking: low\nextensions: all, x\n---\nPrompt.\n", "/p/x.md"))).toBe('/p/x.md:3 — extensions "all, x": `all` stands alone');
	});
});

describe("loadProfiles / resolveProfile / readProfile", () => {
	it("every `*.md` of the directory, by file name; other files are not roles", () => {
		const dir = mkdtempSync(join(tmpdir(), "herdr-profiles-"));
		try {
			writeFileSync(join(dir, "b.md"), "---\nname: b\ndescription: second\nthinking: high\n---\nB.\n");
			writeFileSync(join(dir, "a.md"), "---\nname: a\ndescription: first\nthinking: low\n---\nA.\n");
			writeFileSync(join(dir, "notes.txt"), "not a role");
			mkdirSync(join(dir, "sub"));
			expect([...loadProfiles(dir).keys()]).toEqual(["a", "b"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a missing directory → an error naming the path, the layout and the install command; a file in it that is malformed → its own error", () => {
		const base = mkdtempSync(join(tmpdir(), "herdr-profiles-"));
		const agentDir = join(base, "agent");
		try {
			expect(profilesDirFor(agentDir)).toBe(join(agentDir, "profiles"));
			expect(error(() => readProfile("builder", agentDir, "herdr_launch"))).toBe(
				`herdr_launch profile — ${join(agentDir, "profiles")} does not exist — the role files are the harness's, one per role under the agent directory (<role>.md, YAML front matter + the role's prompt); update the harness: git -C ${agentDir} pull (a machine without it: git clone git@github.com:kcurtet/agent-home.git ${agentDir}, into an empty directory)`,
			);
			mkdirSync(join(agentDir, "profiles"), { recursive: true });
			writeFileSync(join(agentDir, "profiles", "builder.md"), "no front matter here\n");
			expect(error(() => readProfile("builder", agentDir, "herdr_launch"))).toBe(`herdr_launch profile — ${join(agentDir, "profiles", "builder.md")}:1 — no front matter: the file does not start with a \`---\` line`);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("an unknown role is refused listing the known ones with their descriptions; the files are read on every call", () => {
		const base = mkdtempSync(join(tmpdir(), "herdr-profiles-"));
		const agentDir = join(base, "agent");
		try {
			mkdirSync(join(agentDir, "profiles"), { recursive: true });
			writeFileSync(join(agentDir, "profiles", "builder.md"), "---\nname: builder\ndescription: builds\nthinking: low\n---\nBuilds.\n");
			expect(error(() => readProfile("worker", agentDir, "herdr_agent"))).toBe('herdr_agent profile "worker" — unknown; available:\n  builder — builds');
			expect(readProfile("builder", agentDir, "herdr_agent")?.thinking).toBe("low");
			// An edit between two calls is seen by the second.
			writeFileSync(join(agentDir, "profiles", "builder.md"), "---\nname: builder\ndescription: builds fast\nthinking: high\n---\nBuilds fast.\n");
			expect(readProfile("builder", agentDir, "herdr_agent")?.thinking).toBe("high");
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("resolveProfile: the map's entry, or the refusal", () => {
		const profiles = loadProfiles(FIXTURES);
		expect(resolveProfile("reviewer", profiles, "herdr_launch").name).toBe("reviewer");
		expect(error(() => resolveProfile("boss", profiles, "herdr_launch"))).toMatch(/^herdr_launch profile "boss" — unknown; available:\n  builder — .+\n  general — .+\n  reviewer — .+$/);
	});
});

describe("composeProfile: the profile is the base; explicit lists only narrow it", () => {
	const builder = loadProfiles(FIXTURES).get("builder")!;
	const reviewer = loadProfiles(FIXTURES).get("reviewer")!;
	const general = loadProfiles(FIXTURES).get("general")!;

	it("nothing explicit → the profile's: skills, extensions, tools, thinking, model and the body as the appended prompt", () => {
		const model: RoleProfile = { ...builder, model: "p/m", tools: ["read"] };
		expect(composeProfile(model, {}, "herdr_launch")).toEqual({
			skills: ["test-driven-development", "verification-before-completion", "systematic-debugging"],
			extensions: ["pi-herdr"],
			tools: ["read"],
			thinking: "low",
			model: "p/m",
			appendSystemPrompt: builder.body,
		});
		expect(composeProfile(builder, {}, "herdr_launch")).not.toHaveProperty("model");
		expect(composeProfile(builder, {}, "herdr_launch")).not.toHaveProperty("tools");
	});

	it("a list narrows: the call's names, in the profile's order; a name the profile does not carry is refused naming the profile's", () => {
		expect(composeProfile(builder, { skills: ["systematic-debugging", "test-driven-development"] }, "herdr_launch").skills).toEqual(["test-driven-development", "systematic-debugging"]);
		expect(error(() => composeProfile(builder, { skills: ["zzz"] }, "herdr_launch"))).toBe(
			'herdr_launch skills — "zzz" is not in the builder profile\'s skills (test-driven-development, verification-before-completion, systematic-debugging): a list may only narrow the profile\'s',
		);
		expect(error(() => composeProfile(builder, { extensions: ["pi-monitor"] }, "herdr_launch"))).toBe("herdr_launch extensions — \"pi-monitor\" is not in the builder profile's extensions (pi-herdr): a list may only narrow the profile's");
		expect(error(() => composeProfile(reviewer, { tools: ["edit"] }, "herdr_launch"))).toBe('herdr_launch tools — "edit" is not in the reviewer profile\'s tools (read, bash, herdr_*): a list may only narrow the profile\'s');
		expect(composeProfile(reviewer, { tools: ["bash", "read"] }, "herdr_launch").tools).toEqual(["read", "bash"]);
	});

	it("`all` carries every name: a list narrows it to the call's; a boolean is refused with a profile", () => {
		expect(composeProfile(general, {}, "herdr_launch")).toMatchObject({ skills: INHERIT_ALL, extensions: INHERIT_ALL });
		expect(composeProfile(general, { skills: ["code-review", "a"], extensions: ["pi-herdr"] }, "herdr_launch")).toMatchObject({ skills: ["code-review", "a"], extensions: ["pi-herdr"] });
		expect(error(() => composeProfile(builder, { skills: true }, "herdr_launch"))).toBe('herdr_launch skills — with a profile, a list of names that narrows the profile\'s (received true)');
		expect(error(() => composeProfile(builder, { extensions: false }, "herdr_launch"))).toBe('herdr_launch extensions — with a profile, a list of names that narrows the profile\'s (received false)');
	});

	it("thinking: equal is a no-op, different is refused naming the profile's; a tier is refused too", () => {
		expect(composeProfile(builder, { thinking: "low" }, "herdr_launch").thinking).toBe("low");
		expect(error(() => composeProfile(builder, { thinking: "high" }, "herdr_launch"))).toBe('herdr_launch thinking — "high" is not the builder profile\'s level (low): the profile fixes it; drop the param or pass "low"');
		expect(error(() => composeProfile(builder, { tier: "fast" }, "herdr_launch"))).toBe("herdr_launch tier — with a profile the level is the profile's (builder: low); drop the param");
	});

	it("model: the call's overrides; appendSystemPrompt: the call's goes after the body", () => {
		expect(composeProfile(builder, { model: "q/n" }, "herdr_launch").model).toBe("q/n");
		expect(composeProfile({ ...builder, model: "p/m" }, { model: "q/n" }, "herdr_launch").model).toBe("q/n");
		expect(composeProfile(builder, { appendSystemPrompt: "More rules." }, "herdr_launch").appendSystemPrompt).toBe(`${builder.body}\n\nMore rules.`);
		// A profile without a prompt is not a profile (the parse refuses an empty body; the composer does not let one through either).
		expect(error(() => composeProfile({ ...builder, body: "" }, { appendSystemPrompt: "More rules." }, "herdr_launch"))).toBe("herdr_launch profile — builder: the role's prompt is empty — the body of its file");
		expect(composeProfile(builder, {}, "herdr_launch").appendSystemPrompt).toBe(builder.body);
	});
});
