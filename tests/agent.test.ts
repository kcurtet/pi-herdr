import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "../src/client/herdr.ts";
import { withoutPrefix } from "../src/errors.ts";
import { agent, launchArgs, type AgentEnv } from "../src/intents/agent.ts";
import type { Git } from "../src/intents/worktree.ts";
import { loadPresets, presetsDirFor, type Preset, userPresetsFile } from "../src/presets.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

/** The shipped presets, as the extension finds them from its entry file. */
const PRESETS_DIR = presetsDirFor(join(import.meta.dirname, "..", "index.ts"));
const SHIPPED = (): Map<string, Preset> => loadPresets({ dir: PRESETS_DIR, userFile: "/nonexistent/presets.json" });
const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/u" };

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
}

/** Not a git repository, wherever the cwd is: the worktree is refused the way a real repo-less cwd refuses it. */
function noRepo(): Git {
	return {
		run: async (args) =>
			args[0] === "rev-parse" && args[1] === "--show-toplevel" ? { code: 128, stdout: "", stderr: "fatal: not a git repository" } : { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` },
	};
}

/** A temporary agent dir per rig, with this extension present (the child carries it) and the names the presets list resolvable: an extension dir and a skill dir per name. */
function rig(server: FakeHerdr, names: { extensions?: string[]; skills?: string[] } = {}): Rig {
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
	const env = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env });
	const agentEnv: AgentEnv = { env, cwd: "/tmp", launches: new LaunchRegistry(), agentDir, selfExtension, git: noRepo(), presetsDir: PRESETS_DIR };
	return { run: (args) => agent(client, args, agentEnv), agentDir, selfExtension };
}

const methods = (): string[] => fake!.requests.map((r) => r.method);
/** The child's argv, as the fake recorded it at `agent.start`. */
const childArgs = (): string[] => (fake!.requests.find((r) => r.method === "agent.start")?.params as { args: string[] }).args;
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
	it("reviewer + task → the child carries exactly the preset: pi-herdr (and this extension), its one skill, its short prompt, no context files; a workspace of its own; the result is herdr_launch's", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: ["code-review"] });
		const result = await r.run({ preset: "reviewer", task: "revisa src/x.ts", name: "rev", cwd: "/tmp" });
		expect(methods().slice(0, 6)).toEqual(["ping", "session.snapshot", "workspace.create", "agent.start", "agent.get", "agent.prompt"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "rev", focus: false });
		expect(fake.requests[3]?.params).toEqual({
			name: "rev",
			kind: "pi",
			pane_id: result.paneId,
			args: ["--no-skills", "--skill", join(r.agentDir, "skills", "code-review", "SKILL.md"), "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "-e", r.selfExtension, "--no-context-files", "--append-system-prompt", SHIPPED().get("reviewer")?.appendSystemPrompt],
			timeout_ms: 60_000,
		});
		expect(result).toMatchObject({ name: "rev", paneId: result.paneId, workspaceId: result.workspaceId, cwd: "/tmp", blocked: false });
		expect(result.text).toMatch(/^Lanzado rev en w\d+:p\d+ \(workspace w\d+ "rev" · tab w\d+:t\d+ · cwd \/tmp\)\. /);
	});

	it("worker (a worktree by default) with worktree: false → the call wins: a normal launch in cwd, no worktree, the worker's profile", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"] });
		const result = await r.run({ preset: "worker", task: "hazlo", name: "wk", cwd: "/tmp", worktree: false });
		expect(methods()).not.toContain("worktree.create");
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "wk", focus: false });
		expect(childArgs()).toEqual(["--no-skills", "--no-extensions", "-e", join(r.agentDir, "extensions", "pi-herdr", "index.ts"), "-e", r.selfExtension, "--no-context-files", "--append-system-prompt", SHIPPED().get("worker")?.appendSystemPrompt]);
		// The flag was given, so the launch says nothing about repos.
		expect(result.note).toBeUndefined();
		expect(result.text).toMatch(/^Lanzado wk en w\d+:p\d+ \(workspace w\d+ "wk" · tab w\d+:t\d+ · cwd \/tmp\)\. /);
	});

	it("worker without the flag, cwd outside a repo → the preset's worktree reaches the launch and its validation refuses it; nothing is created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"] });
		expect(await error(() => r.run({ preset: "worker", task: "hazlo", cwd: "/tmp" }))).toMatch(/^herdr_launch worktree — .*/);
		expect(fake.requests).toEqual([]);
	});

	it("unknown preset → an error listing every available name; nothing is created, nothing is even asked of herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ preset: "boss", task: "t", cwd: "/tmp" }))).toBe('herdr_agent preset "boss" — desconocido; disponibles: master, orchestrator, reviewer, scratch, worker');
		expect(fake.requests).toEqual([]);
	});

	it("no preset, or a timeout that is not a duration → a validation error before anything", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect(await error(() => r.run({ task: "t", cwd: "/tmp" }))).toBe("herdr_agent preset — hace falta el nombre del preset (recibido undefined)");
		expect(await error(() => r.run({ preset: "worker", task: "t", cwd: "/tmp", worktree: false, timeout: "later" }))).toBe('herdr_agent timeout — debe ser una duración: 30s, 45m o 2h (un número entero son segundos); recibido "later"');
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_agent: the user's file, read on every call", () => {
	it("a preset added in the file works on the next call, no reload; one with a shipped name replaces it whole", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: ["code-review"] });
		expect(await error(() => r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" }))).toMatch(/desconocido; disponibles: master, orchestrator, reviewer, scratch, worker$/);
		const file = userPresetsFile(r.agentDir);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ mine: { skills: ["code-review"], topology: "pane" }, reviewer: { extensions: [], worktree: true } }));
		const mine = await r.run({ preset: "mine", task: "t", cwd: "/tmp", name: "m" });
		expect(methods().slice(0, 4)).toEqual(["ping", "session.snapshot", "pane.split", "agent.start"]);
		expect(childArgs()).toEqual(["--no-skills", "--skill", join(r.agentDir, "skills", "code-review", "SKILL.md"), "--no-extensions", "-e", r.selfExtension, "--no-context-files"]);
		expect(mine.paneId).toMatch(/^w1:p\d+$/);
		// Replaced whole: the shipped reviewer's worktree false became true, and /tmp is no repo.
		expect(await error(() => r.run({ preset: "reviewer", task: "t", cwd: "/tmp" }))).toMatch(/^herdr_launch worktree — .*/);
		// The error lists the user's preset too.
		expect(await error(() => r.run({ preset: "boss", task: "t", cwd: "/tmp" }))).toMatch(/disponibles: master, orchestrator, reviewer, scratch, worker, mine$/);
	});

	it("a malformed file is an error naming it and the path inside — never a fallback to the shipped value", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { extensions: ["pi-herdr"], skills: ["code-review"] });
		const file = userPresetsFile(r.agentDir);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ reviewer: { skills: "code-review" } }));
		expect(await error(() => r.run({ preset: "reviewer", task: "t", cwd: "/tmp" }))).toBe(`${file}: reviewer.skills — debe ser true (heredar) o una lista de nombres (recibido "code-review")`);
		expect(fake.requests).toEqual([]);
	});
});

describe("herdr_agent: scratch and the two fields the launch is given in parallel (#92)", () => {
	it("scratch: a tab in this session's workspace, the user's whole profile inherited (no flag at all), no task → the agent starts idle", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ preset: "scratch", cwd: "/tmp" });
		expect(methods()).toEqual(["ping", "session.snapshot", "tab.create", "agent.start", "agent.get"]);
		expect(childArgs()).toEqual([]);
		expect(result).toMatchObject({ name: "pi", tabId: expect.stringMatching(/^w1:t\d+$/), cwd: "/tmp", blocked: false });
		expect(result.text).toContain("Sin encargo");
	});

	it("launchArgs: the preset as defaults, the call on top; $project is the basename of the agent's cwd; timeout and label travel in the argument object for the launch to read", () => {
		const presets = SHIPPED();
		const orchestrator = launchArgs(presets.get("orchestrator")!, { task: "t" }, "/home/u/dev/pi-herdr");
		expect(orchestrator).toMatchObject({ topology: "workspace", worktree: false, label: "pi-herdr", extensions: ["pi-herdr", "pi-monitor"], skills: ["writing-for-agents", "code-review", "finishing-a-development-branch"], contextFiles: false, appendSystemPrompt: expect.stringContaining("orquestador") });
		expect(launchArgs(presets.get("orchestrator")!, { taskRef: "docs/x.md", cwd: "/home/u/dev/foo" }, "/elsewhere")).toMatchObject({ task: undefined, taskRef: "docs/x.md", cwd: "/home/u/dev/foo", label: "foo" });
		const worker = launchArgs({ ...presets.get("worker")!, timeout: "2h" }, { task: "t", name: "n" }, "/o");
		expect(worker).toMatchObject({ name: "n", worktree: true, topology: "workspace", timeout: "2h" });
		expect(worker.label).toBeUndefined();
		expect(launchArgs({ ...presets.get("worker")!, timeout: "2h" }, { task: "t", timeout: "45m", worktree: false }, "/o")).toMatchObject({ timeout: "45m", worktree: false });
		expect(launchArgs(presets.get("scratch")!, {}, "/o")).toMatchObject({ extensions: true, skills: true, contextFiles: true, topology: "tab", worktree: false });
	});
});
