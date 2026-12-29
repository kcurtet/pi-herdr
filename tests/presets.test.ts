import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrToolsError, withoutPrefix } from "../src/errors.ts";
import { loadPresets, parsePreset, presetsDirFor, PROJECT_LABEL, resolveLabel, resolvePreset, userPresetsFile, type PresetsSource } from "../src/presets.ts";

/** The shipped presets, as the extension finds them from its entry file. */
const SHIPPED: PresetsSource = { dir: presetsDirFor(join(import.meta.dirname, "..", "index.ts")), userFile: "/nonexistent/presets.json" };

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A source with an empty presets dir and a user file to write (or not). */
function source(): PresetsSource & { write(text: string): void } {
	const base = mkdtempSync(join(tmpdir(), "herdr-presets-"));
	tmpDirs.push(base);
	const dir = join(base, "presets");
	mkdirSync(dir);
	const userFile = join(base, "agent", "herdr-tools", "presets.json");
	return { dir, userFile, write: (text) => void (mkdirSync(join(userFile, ".."), { recursive: true }), writeFileSync(userFile, text)) };
}

/** What a validation error says, without the prefix every error carries. */
const why = (run: () => unknown): string => {
	try {
		run();
	} catch (err) {
		expect(err).toBeInstanceOf(HerdrToolsError);
		return withoutPrefix(err);
	}
	throw new Error("expected a validation error");
};

describe("the shipped presets (#93)", () => {
	it("five, named by their file, each valid under the one schema — master, orchestrator, reviewer, scratch, worker", () => {
		expect([...loadPresets(SHIPPED).keys()]).toEqual(["master", "orchestrator", "reviewer", "scratch", "worker"]);
	});

	it("the ruling: three roles in a workspace of their own and the reviewer with no topology of its own (the cwd decides, NUT-178); only the worker gets a worktree; master and orchestrator carry the project's name", () => {
		const presets = loadPresets(SHIPPED);
		for (const name of ["master", "orchestrator", "worker"]) expect(presets.get(name)?.topology, name).toBe("workspace");
		expect(presets.get("worker")).toMatchObject({ worktree: true, extensions: ["pi-herdr"], skills: ["test-driven-development", "verification-before-completion", "systematic-debugging"], contextFiles: false });
		expect(presets.get("worker")?.label).toBeUndefined();
		// NUT-178: the preset is the role, not the placement — no topology of its own: beside the agent whose cwd it takes, else a tab (D28).
		expect(presets.get("reviewer")).toMatchObject({ worktree: false });
		expect(presets.get("reviewer")?.topology).toBeUndefined();
		expect(presets.get("reviewer")?.label).toBeUndefined();
		for (const name of ["master", "orchestrator"]) {
			expect(presets.get(name), name).toMatchObject({ worktree: false, topology: "workspace", label: PROJECT_LABEL, contextFiles: false });
			expect(presets.get(name)?.extensions, name).toEqual(["pi-herdr", "pi-monitor"]);
		}
		// D26b: a preset cuts context, it does not restrict — no field of the schema can restrict anything, and every role keeps its own prompt, in English (the worker's and the reviewer's were born in English, NUT-187; NUT-185 translated the master's and the orchestrator's).
		for (const name of ["master", "orchestrator"]) expect(presets.get(name)?.appendSystemPrompt, name).toMatch(/^You are the (master|orchestrator):/);
		expect(presets.get("worker")?.appendSystemPrompt).toMatch(/^You are a worker:/);
		expect(presets.get("reviewer")?.appendSystemPrompt).toMatch(/^You are the reviewer:/);
	});

	// NUT-187 (the pins are on meaning, not wording): the worker asks its orchestrator in codemode instead of guessing and knows what a reviewer's messages are; the reviewer introduces itself to its builder, watches its HEAD and answers with a verdict.
	it("NUT-187: the worker's prompt asks the orchestrator in codemode (tools.herdr_ask) and says a reviewer may introduce itself; the reviewer's introduces itself (tools.herdr_send), watches the builder's HEAD and ends in VERDICT:", () => {
		const worker = loadPresets(SHIPPED).get("worker")?.appendSystemPrompt ?? "";
		expect(worker).toContain("tools.herdr_ask(");
		expect(worker).toContain("introduce itself");
		// A reviewer's findings are work: answered to the reviewer, done and not done, through the herdr tools in codemode.
		expect(worker).toContain("tools.herdr_send(");
		expect(worker).toMatch(/done: .* · not done:/);
		// The orchestrator's address is the trailer's pane, not a name baked into the preset.
		expect(worker).toContain("[herdr]");

		const reviewer = loadPresets(SHIPPED).get("reviewer")?.appendSystemPrompt ?? "";
		expect(reviewer).toContain("tools.herdr_send(");
		expect(reviewer).toContain("introduce yourself");
		expect(reviewer).toContain("tools.herdr_ask(");
		expect(reviewer).toContain("[herdr]");
		// Continuous mode: the builder's HEAD watched, each commit reviewed, the two verdicts when asked.
		expect(reviewer).toMatch(/git rev-parse HEAD/);
		for (const verdict of ["VERDICT: MERGE", "VERDICT: FIX"]) expect(reviewer).toContain(verdict);
		expect(reviewer).toMatch(/VERDICT: (MERGE|FIX)[^\n]*$/);
	});

	// NUT-171: the process skills travel with the preset — the worker tests first, verifies before claiming, debugs systematically; the reviewer verifies too. Exactly these.
	it("worker carries the three process skills and the reviewer code-review plus verification — exactly, in this order; master, orchestrator and scratch untouched", () => {
		const presets = loadPresets(SHIPPED);
		expect(presets.get("worker")?.skills).toEqual(["test-driven-development", "verification-before-completion", "systematic-debugging"]);
		expect(presets.get("reviewer")?.skills).toEqual(["code-review", "verification-before-completion"]);
		expect(presets.get("master")?.skills).toEqual(["to-spec", "to-tickets", "writing-for-agents"]);
		expect(presets.get("orchestrator")?.skills).toEqual(["writing-for-agents", "code-review", "finishing-a-development-branch"]);
		expect(presets.get("scratch")?.skills).toBe(true);
	});

	// NUT-63: a list owns the list — nothing of ours is injected behind it — so a role whose prompt relies on the herdr tools must name `pi-herdr` itself.
	it("every shipped preset whose prompt names a herdr tool lists `pi-herdr` in its own extensions (D1: a list owns the list); scratch inherits everything", () => {
		const presets = loadPresets(SHIPPED);
		for (const [name, preset] of presets) {
			if (preset.appendSystemPrompt === undefined || !/herdr_[a-z]+/.test(preset.appendSystemPrompt)) continue;
			expect(preset.extensions === true || preset.extensions?.includes("pi-herdr"), `${name}: its prompt uses the herdr tools`).toBe(true);
		}
		// The worker asks with herdr_ask and reports with herdr_send (to its orchestrator and to its reviewer, NUT-187); the reviewer and the orchestrator are talked to the same way.
		for (const name of ["master", "orchestrator", "worker", "reviewer"]) expect(loadPresets(SHIPPED).get(name)?.extensions, name).toContain("pi-herdr");
		expect(loadPresets(SHIPPED).get("scratch")?.extensions).toBe(true);
	});

	it("no shipped preset tells the model a tool that no longer exists: not herdr_delegate, herdr_watch, herdr_unwatch, herdr_dispatch, not pi-monitor", () => {
		// The prompt and the description both reach the model (the description in the unknown-preset listing).
		for (const [name, preset] of loadPresets(SHIPPED)) {
			for (const field of ["description", "appendSystemPrompt"] as const) {
				const text = preset[field] ?? "";
				for (const gone of ["herdr_delegate", "herdr_watch", "herdr_unwatch", "herdr_dispatch", "pi-monitor"]) expect(text, `${name}.${field}`).not.toContain(gone);
			}
		}
	});

	it("scratch: a bare pi with the user's whole profile — inherits extensions and skills, reads its context files, no worktree, a tab here", () => {
		expect(loadPresets(SHIPPED).get("scratch")).toMatchObject({ extensions: true, skills: true, contextFiles: true, worktree: false, topology: "tab" });
	});
});

describe("the schema: one for the shipped files and the user's", () => {
	it("defaults: nothing given is an empty, closed (but for extensions: absent, not a list), non-worktree preset with no topology of its own (NUT-178: the launch decides — a tab, or beside the agent whose cwd it takes)", () => {
		expect(parsePreset({}, "f", "x")).toEqual({ description: "", skills: [], contextFiles: false, worktree: false });
		// An omitted `extensions` is not `[]`: the launch's default applies (NUT-63).
		expect(parsePreset({ extensions: [] }, "f", "x")).toEqual({ description: "", extensions: [], skills: [], contextFiles: false, worktree: false });
	});

	it("every field, with true for inherit and a duration for timeout; optional fields appear only when given", () => {
		expect(parsePreset({ description: "d", extensions: true, skills: ["a"], contextFiles: true, model: "p/m", thinking: "low", appendSystemPrompt: "s", worktree: true, topology: "pane", label: "$project", timeout: "1h30m" }, "f", "x")).toEqual({
			description: "d", extensions: true, skills: ["a"], contextFiles: true, model: "p/m", thinking: "low", appendSystemPrompt: "s", worktree: true, topology: "pane", label: "$project", timeout: "1h30m",
		});
	});

	it("an unknown key is refused with the path inside the file and the valid keys", () => {
		expect(why(() => parsePreset({ extensions: [], readOnly: true }, "presets/x.json"))).toBe("presets/x.json: readOnly — unknown key (valid: description, extensions, skills, contextFiles, model, thinking, appendSystemPrompt, profile, worktree, topology, label, timeout)");
	});

	// NUT-205: a preset names its role; the name is checked where the roles are (the launch's `readProfile`, which lists the known ones) — here it is a non-empty string or nothing.
	it("NUT-205: `profile` is the role the preset launches with — a non-empty role name, absent by default", () => {
		expect(parsePreset({ profile: "builder" }, "f", "x")).toEqual({ description: "", profile: "builder", skills: [], contextFiles: false, worktree: false });
		expect(why(() => parsePreset({ profile: "" }, "f", "x"))).toBe('f: x.profile — must be a non-empty string (received "")');
		expect(why(() => parsePreset({ profile: 42 }, "f", "x"))).toBe("f: x.profile — must be a non-empty string (received 42)");
	});

	it("a wrong value names the field (and the entry, the index) and shows what came", () => {
		const cases: [unknown, string][] = [
			[[], "f — must be an object (received [])"],
			[{ description: "" }, "f: description — must be a non-empty string (received \"\")"],
			[{ extensions: false }, "f: extensions — must be true (inherit) or a list of names (received false)"],
			[{ extensions: ["a", 42] }, "f: extensions[1] — must be a non-empty name (received 42)"],
			[{ skills: "a" }, "f: skills — must be true (inherit) or a list of names (received \"a\")"],
			[{ contextFiles: "yes" }, "f: contextFiles — must be true or false (received \"yes\")"],
			[{ worktree: 1 }, "f: worktree — must be true or false (received 1)"],
			[{ model: "" }, "f: model — must be a non-empty string (received \"\")"],
			[{ thinking: "high " }, "f: thinking — must be a thinking level (received \"high \")"],
			[{ topology: "split" }, "f: topology — must be tab, pane or workspace (received \"split\")"],
			[{ timeout: 45 }, "f: timeout — must be a duration: 30s, 45m or 2h (a lone integer is seconds); received 45"],
			[{ timeout: "1h30" }, "f: timeout — must be a duration: 30s, 45m or 2h (a lone integer is seconds); received \"1h30\""],
			[{ label: "  " }, "f: label — must be a non-empty string (received \"  \")"],
		];
		for (const [raw, expected] of cases) expect(why(() => parsePreset(raw, "f")), JSON.stringify(raw)).toBe(expected);
		// Inside the user's file the entry's name prefixes the field.
		expect(why(() => parsePreset({ worktree: 1 }, "f", "worker"))).toBe("f: worker.worktree — must be true or false (received 1)");
	});

	it("$project is the basename of cwd — with or without a trailing slash, the root has none", () => {
		expect(resolveLabel(PROJECT_LABEL, "/home/u/dev/pi-herdr")).toBe("pi-herdr");
		expect(resolveLabel(PROJECT_LABEL, "/home/u/dev/pi-herdr/")).toBe("pi-herdr");
		expect(resolveLabel(PROJECT_LABEL, "/")).toBeUndefined();
		expect(resolveLabel("literal", "/x")).toBe("literal");
		expect(resolveLabel(undefined, "/x")).toBeUndefined();
	});
});

describe("the user's file: read on every call, replaced by name, added by name", () => {
	it("absent → the shipped ones only", () => {
		const s = source();
		writeFileSync(join(s.dir, "a.json"), JSON.stringify({ skills: ["a"] }));
		writeFileSync(join(s.dir, "b.json"), "{}");
		expect([...loadPresets(s).keys()]).toEqual(["a", "b"]);
	});

	it("an entry with a shipped name replaces that preset whole and keeps its place; another is added after the shipped ones", () => {
		const s = source();
		writeFileSync(join(s.dir, "a.json"), JSON.stringify({ skills: ["a"], worktree: true }));
		writeFileSync(join(s.dir, "b.json"), "{}");
		s.write(JSON.stringify({ b: { worktree: true, label: "lit" }, mine: { extensions: true } }));
		const presets = loadPresets(s);
		expect([...presets.keys()]).toEqual(["a", "b", "mine"]);
		// Replaced whole: nothing of the shipped one survives.
		expect(presets.get("b")).toEqual({ description: "", skills: [], contextFiles: false, worktree: true, label: "lit" });
		expect(presets.get("mine")).toMatchObject({ extensions: true });
		expect(presets.get("a")).toMatchObject({ skills: ["a"], worktree: true });
	});

	it("read on every call: a file written, changed or removed between two calls is seen by the next one, no reload", () => {
		const s = source();
		expect(loadPresets(s).has("mine")).toBe(false);
		s.write(JSON.stringify({ mine: { topology: "pane" } }));
		expect(loadPresets(s).get("mine")?.topology).toBe("pane");
		s.write(JSON.stringify({ mine: { topology: "tab" } }));
		expect(loadPresets(s).get("mine")?.topology).toBe("tab");
		rmSync(s.userFile);
		expect(loadPresets(s).has("mine")).toBe(false);
	});

	it("malformed: the error names the file; nothing falls back to a shipped value", () => {
		const s = source();
		s.write("{ not json");
		expect(why(() => loadPresets(s))).toMatch(/^.* — not JSON: /);
		s.write("[]");
		expect(why(() => loadPresets(s))).toBe(`${s.userFile} — must be an object: one preset per name (received [])`);
	});

	it("malformed: the error names the entry and the field inside the file", () => {
		const s = source();
		s.write(JSON.stringify({ "Bad Name": {} }));
		expect(why(() => loadPresets(s))).toBe(`${s.userFile}: Bad Name — invalid preset name (/^[a-z][a-z0-9_-]{0,31}$/)`);
		s.write(JSON.stringify({ a: { worktree: "yes" } }));
		expect(why(() => loadPresets(s))).toBe(`${s.userFile}: a.worktree — must be true or false (received "yes")`);
	});

	it("a shipped file that does not pass the schema is an error naming it", () => {
		const s = source();
		writeFileSync(join(s.dir, "a.json"), JSON.stringify({ topology: "everywhere" }));
		expect(why(() => loadPresets(s))).toBe(`${join(s.dir, "a.json")}: topology — must be tab, pane or workspace (received "everywhere")`);
	});

	it("a presets dir that cannot be read is an error, never an empty list", () => {
		const base = mkdtempSync(join(tmpdir(), "herdr-presets-"));
		tmpDirs.push(base);
		expect(why(() => loadPresets({ dir: join(base, "nowhere"), userFile: "/nonexistent/presets.json" }))).toMatch(/^presets — cannot read .*nowhere \(ENOENT\)$/);
	});
});

describe("resolvePreset", () => {
	it("unknown → an error listing every available preset, one per line with its description, shipped first then the user's", () => {
		const presets = new Map<string, ReturnType<typeof parsePreset>>([
			["master", parsePreset({ description: "the user's pi" }, "f")],
			["mine", parsePreset({ description: "my own" }, "f")],
		]);
		expect(why(() => resolvePreset("worker", presets, "herdr_agent preset"))).toBe('herdr_agent preset "worker" — unknown; available:\n  master — the user\'s pi\n  mine — my own');
		expect(resolvePreset("mine", presets, "herdr_agent preset")).toBe(presets.get("mine"));
	});
});
