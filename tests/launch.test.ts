import { afterEach, describe, expect, it } from "vitest";
import { pollUntil, tick } from "./wait.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import type { AgentStatus, AgentInfo, PaneInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { gitRunner } from "../src/git.ts";
import { closeTargets } from "../src/intents/close.ts";
import { launch, type LaunchEnv, type LaunchResult } from "../src/intents/launch.ts";
import { status } from "../src/intents/status.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { sampleSnapshot, startFakeHerdr, withoutSession, type FakeHerdr } from "./fake-herdr.ts";
import { basename } from "node:path";
import { SETUP_LINES, SETUP_OUTPUT_TAIL_CHARS, type Git } from "../src/intents/worktree.ts";
import { rawWindowFor } from "../src/readclean.ts";
import { createWatcher } from "../src/watcher/watcher.ts";
import { slugify } from "../src/intents/names.ts";
import { fakeRegistry } from "./fake-model-registry.ts";

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };

interface Rig {
	client: HerdrClient;
	launches: LaunchRegistry;
	/** Env the launch intent receives; `env.HERDR_SOCKET_PATH` is set per test. */
	env: Record<string, string | undefined>;
	/** Where `selfExtension` points: created by a test that wants the child to carry this extension. */
	selfDir: string;
	/** NUT-187: where a prompt text is written for the child (a temp dir; never the real `~`). */
	promptsDir: string;
	run(args: Record<string, unknown>): ReturnType<typeof launch>;
	close(args: { targets?: string[]; force?: boolean }): Promise<string>;
	status(args?: Record<string, unknown>): Promise<string>;
}

/** A temporary pi agent dir per rig: no config, no state integration; `selfExtension` points nowhere unless a test creates it. */
function tmpAgentDir(): { agentDir: string; selfExtension: string } {
	const base = mkdtempSync(join(tmpdir(), "herdr-launch-"));
	tmpDirs.push(base);
	return { agentDir: join(base, "agent"), selfExtension: join(base, "self", "index.ts") };
}

function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}, opts: Partial<Pick<LaunchEnv, "paneReadyWaitMs" | "readyWaitMs" | "promptWaitMs" | "paneReadyRetryMs" | "readyPollMs" | "promptRetryMs" | "git" | "setupTimeoutMs" | "setupClock" | "promptsDir" | "cwd" | "modelRegistry">> = {}): Rig {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	const pi = tmpAgentDir();
	const promptsDir = opts.promptsDir ?? join(mkdtempSync(join(tmpdir(), "herdr-prompts-")), "prompts");
	tmpDirs.push(dirname(promptsDir));
	const client = createClient({ env: herdrEnv });
	const launches = new LaunchRegistry();
	const owned = new OwnedRegistry();
	const git = opts.git ?? fakeGit({});
	const launchEnv = { env: herdrEnv, cwd: "/tmp", launches, owned, git, ...pi, promptsDir, modelRegistry: fakeRegistry(), ...opts };
	return {
		client,
		launches,
		env: herdrEnv,
		selfDir: pi.selfExtension,
		promptsDir,
		run: (args) => launch(client, args, launchEnv),
		close: (args) => closeTargets({ client, owned, launches, env: herdrEnv, git: { run: gitRunner } }, args),
		status: (args) => status(client, args ?? {}, { home: "/home/u", launched: launches.live() }),
	};
}

const methods = (server: FakeHerdr): string[] => server.requests.map((r) => r.method);
/** The self extension, created where the rig says: its mere existence makes the child carry the herdr tools. */
function withSelfExtension(r: Rig): void {
	mkdirSync(dirname(r.selfDir), { recursive: true });
	writeFileSync(r.selfDir, "// extension\n");
}

describe("herdr_launch: tracer bullet (topology workspace, asked explicitly)", () => {
	it("workspace.create → agent.start → agent.get (ready) → agent.prompt; nothing waits; the result names the agent and where it lives", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The child carries this extension: the trailer it gets below is then honest (a child without `-e` could not use it).
		withSelfExtension(r);
		const result = await r.run({ task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
		expect(result).toEqual({
			name: "responde-solo",
			paneId: result.paneId,
			tabId: result.tabId,
			workspaceId: result.workspaceId,
			cwd: "/tmp",
			blocked: false,
			text: `Launched responde-solo in ${result.paneId} (workspace ${result.workspaceId} "${result.name}" · tab ${result.tabId} · cwd /tmp). Nothing waits here: the watcher tells you as soon as it settles (idle|done) — SETTLED <state> responde-solo ${result.paneId}, with its last lines — and also with BLOCKED, GONE or TIMEOUT. Meanwhile: herdr_status, herdr_read; close it with herdr_close.`,
		});
		expect(methods(fake).slice(0, 6)).toEqual(["ping", "session.snapshot", "workspace.create", "agent.start", "agent.get", "agent.prompt"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "responde-solo", focus: false });
		// NUT-237: the argv without the session flag every launch begins with (pinned in revive.test.ts).
		expect(withoutSession(fake.requests[3]?.params.args as string[])).toEqual(["--no-skills", "--no-extensions", "-e", r.selfDir, "--no-context-files"]);
		expect(fake.requests[3]?.params).toMatchObject({ name: "responde-solo", kind: "pi", pane_id: result.paneId, timeout_ms: 60_000 });
		expect(fake.requests[4]?.params).toEqual({ target: "responde-solo" });
		// Every pi child gets the mailbox trailer (R1): the fake's snapshot names this session's agent (w1:p1) `alpha`.
		expect(fake.requests[5]?.params).toEqual({
			target: "responde-solo",
			text: 'responde solo OK\n\n---\n[herdr] Orchestrator: alpha — to ask, herdr_ask({ to: "alpha" }); to report without blocking, herdr_send({ to: "alpha" }). Answer briefly, only the answer.',
		}); // interactive_ready at once in the default fake
		expect(r.launches.live()).toEqual([expect.objectContaining({ name: "responde-solo", topology: "workspace", targetId: result.workspaceId, paneId: result.paneId, tabId: result.tabId, workspaceId: result.workspaceId, cwd: "/tmp", status: "live" })]);
		// The launch does not follow the agent: no subscription, no agent.wait.
		expect(methods(fake)).not.toContain("events.subscribe");
		expect(methods(fake)).not.toContain("agent.wait");
	});
});

describe("herdr_launch: task optional", () => {
	it("no task → the agent is started and left idle, nothing is prompted; default name pi, in a tab of this workspace (the default, D28)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ cwd: "/tmp" });
		expect(result.name).toBe("pi");
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start", "agent.get"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "pi", workspace_id: "w1", focus: false });
		// Nothing was prompted: no agent.prompt in the whole run, and the text says the agent is idle.
		expect(methods(fake)).not.toContain("agent.prompt");
		expect(result.text).toContain("No task");
	});

	it("no task, but `timeout` or `close` given → the result says both do nothing: no prompt, nothing to time or to close", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ cwd: "/tmp", timeout: "1m", close: true });
		expect(result.text).toContain("No task");
		expect(result.text).toContain("timeout and close do nothing without a task");
		// The record is un-prompted: the watcher never follows it, so the clock and the close are inert there too.
		expect(r.launches.live()[0]).toEqual(expect.objectContaining({ prompted: false }));
		expect(methods(fake)).not.toContain("agent.prompt");
	});
});

describe("herdr_launch: topologies", () => {
	// D28 (NUT-175): without a worktree an agent opens a tab of the launcher's workspace; a new workspace only when asked.
	it("no topology → a new tab of THIS session's workspace (the default, D28): tab.create anchored to it; the result and the record name the tab, never a workspace of its own", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "tab default" });
		expect(methods(fake).slice(0, 5)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start", "agent.get"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "tab-default", workspace_id: "w1", focus: false });
		expect(result).toEqual({
			name: "tab-default",
			paneId: result.paneId,
			tabId: result.tabId,
			workspaceId: "w1",
			cwd: "/tmp",
			blocked: false,
			text: `Launched tab-default in ${result.paneId} (tab ${result.tabId} in workspace w1 · cwd /tmp). Nothing waits here: the watcher tells you as soon as it settles (idle|done) — SETTLED <state> tab-default ${result.paneId}, with its last lines — and also with BLOCKED, GONE or TIMEOUT. Meanwhile: herdr_status, herdr_read; close it with herdr_close.`,
		});
		expect(result.tabId).toMatch(/^w1:t\d+$/);
		expect(r.launches.live()).toEqual([expect.objectContaining({ name: "tab-default", topology: "tab", targetId: result.tabId, paneId: result.paneId, tabId: result.tabId, workspaceId: "w1", cwd: "/tmp", status: "live" })]);
	});

	it("topology workspace → a new workspace of its own, labelled with the agent's name (D28: only when asked)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "own workspace", topology: "workspace" });
		expect(methods(fake).slice(0, 3)).toEqual(["ping", "session.snapshot", "workspace.create"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "own-workspace", focus: false });
		expect(result.workspaceId).not.toBe("w1");
		expect(result.text).toContain(`(workspace ${result.workspaceId} "own-workspace" · tab ${result.tabId} · cwd /tmp)`);
		expect(r.launches.live()[0]).toMatchObject({ topology: "workspace", targetId: result.workspaceId, workspaceId: result.workspaceId });
	});

	it("topology pane → pane.split right of THIS session's pane", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: "w1:p2" });
		const result = await r.run({ task: "pane test", topology: "pane" });
		expect(methods(fake)[2]).toBe("pane.split");
		// NUT-234: the one split a launch makes, by hand — at BESIDE_RATIO.
		expect(fake.requests[2]?.params).toEqual({ direction: "right", cwd: "/tmp", target_pane_id: "w1:p2", focus: false, ratio: 0.45 });
		expect(r.launches.live()[0]).toMatchObject({ topology: "pane", targetId: result.paneId, paneId: result.paneId });
	});

	it("topology tab → tab.create in THIS session's workspace, labelled with the agent's name", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "tab test", topology: "tab" });
		expect(fake.requests[2]?.params).toEqual({ cwd: "/tmp", label: "tab-test", workspace_id: "w1", focus: false });
		expect(r.launches.live()[0]).toMatchObject({ topology: "tab", targetId: result.tabId, workspaceId: "w1" });
	});

	it("topology tab without HERDR_WORKSPACE_ID → error before any effect: inside herdr the missing anchor is named; outside herdr `sin herdr` comes first (the default tab never hides it)", async () => {
		fake = await startFakeHerdr();
		const inside = rig(fake, { HERDR_WORKSPACE_ID: undefined });
		await expect(inside.run({ task: "x", topology: "tab" })).rejects.toThrow(/^herdr-tools: herdr_launch topology tab — HERDR_WORKSPACE_ID absent — the tab cannot be anchored to this session's workspace$/);
		const outside = rig(fake, { HERDR_ENV: undefined, HERDR_WORKSPACE_ID: undefined });
		await expect(outside.run({ task: "x" })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		expect(methods(fake)).toEqual([]);
	});

	it("topology pane without HERDR_PANE_ID → error before any effect", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: undefined });
		await expect(r.run({ task: "x", topology: "pane" })).rejects.toThrow(/HERDR_PANE_ID absent/);
		expect(methods(fake)).toEqual([]);
	});
});

describe("herdr_launch: names", () => {
	it("a slug of the task is the default name (v1's rule: first words, no stopwords)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "Revisa el modulo de nombres", cwd: "/tmp" });
		expect(result.name).toBe("revisa-modulo-nombres");
	});

	it("the default name gets -2…-99 against a LIVE agent with that name", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const first = await r.run({ task: "responde solo OK", cwd: "/tmp" });
		// A second launch with the same task, in a cwd no agent lives in (NUT-234 would open it in the first's workspace otherwise): the first agent is live → suffix.
		const other = mkdtempSync(join(tmpdir(), "herdr-launch-cwd-"));
		tmpDirs.push(other);
		const second = await r.run({ task: "responde solo OK", cwd: other });
		expect(first.name).toBe("responde-solo");
		expect(second.name).toBe("responde-solo-2");
		expect(fake.requests.filter((q) => q.method === "tab.create").map((q) => q.params.label)).toEqual(["responde-solo", "responde-solo-2"]);
	});

	it("no task → pi; a live pi → pi-2", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		expect((await r.run({ cwd: "/tmp" })).name).toBe("pi");
		expect((await r.run({ cwd: "/tmp" })).name).toBe("pi-2");
	});

	it("an explicit name that collides with a live agent → error suggesting -2, nothing created", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// `alpha` is live in the fake's snapshot: the error suggests the suffix and nothing is created.
		await expect(r.run({ name: "alpha", task: "otra vez", cwd: "/tmp" })).rejects.toThrow(/herdr_launch name "alpha" — a live agent with that name already exists; try "alpha-2"/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot"]);
	});

	it("an explicit name without a task → started idle under that name; agent.prompt is never sent (AC2)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ name: "solo", cwd: "/tmp" });
		expect(result.name).toBe("solo");
		expect(fake.requests.find((q) => q.method === "tab.create")?.params.label).toBe("solo");
		expect(fake.requests.find((q) => q.method === "agent.start")?.params.name).toBe("solo");
		expect(methods(fake)).not.toContain("agent.prompt");
		expect(fake.turnsOf(result.paneId)).toEqual([]);
		expect(result.text).toContain("No task");
	});

	it("an invalid name → error before any effect", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ name: "Bad Name", cwd: "/tmp" })).rejects.toThrow(/herdr_launch name "Bad Name" — invalid/);
		expect(methods(fake)).toEqual([]);
	});

	it("the default name never takes a name this session launched and is still live", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ name: "gamma", cwd: "/tmp" });
		expect((await r.run({ task: "gamma", cwd: "/tmp" })).name).toBe("gamma-2");
	});
});

describe("herdr_launch: pi knobs", () => {
	it("kind claude + model → error naming the param, zero herdr requests", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ task: "x", kind: "claude", model: "opus" })).rejects.toThrow(/herdr_launch model — only apply to kind "pi" \(asked: "claude"\)/);
		expect(methods(fake)).toEqual([]);
	});

	it("kind claude → started with no pi args", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "x", kind: "claude" });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ kind: "claude", args: [] });
	});

	it("tier fast → the tier's argv", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "x", tier: "fast" });
		const args = (fake.requests.find((q) => q.method === "agent.start")?.params.args as string[]).join(" ");
		expect(args).toContain("--thinking low");
	});
});

describe("herdr_launch: appendSystemPrompt goes through a file (NUT-187)", () => {
	// herdr 0.9.5 refuses a multi-line `--append-system-prompt` argument in a worktree pane ("agent arguments cannot be
	// encoded safely for the target shell"); pi reads a path as the file's content. One code path: a text is always written.
	it("a text → written verbatim to <promptsDir>/<paneId>.txt and passed as that path, newline or not; the file goes when the record closes", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const text = "You are a worker.\n\n```js\nawait tools.herdr_send({ to: \"w1:p1\", text: \"x\" });\n```";
		const result = await r.run({ task: "x", appendSystemPrompt: text, name: "p" });
		const file = join(r.promptsDir, `${result.paneId}.txt`);
		const args = fake.requests.find((q) => q.method === "agent.start")?.params.args as string[];
		expect(args.slice(-2)).toEqual(["--append-system-prompt", file]);
		expect(args).not.toContain(text);
		expect(readFileSync(file, "utf8")).toBe(text);
		expect(r.launches.live().find((x) => x.name === "p")?.promptFile).toBe(file);
		await r.close({ targets: ["p"] });
		expect(existsSync(file)).toBe(false);
	});

	it("a single-line text takes the same path — no branch on the bug", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "x", appendSystemPrompt: "sé breve", name: "p" });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params.args).toContain(join(r.promptsDir, `${result.paneId}.txt`));
	});

	it("a path that exists is the user's own file: passed through untouched, never written over, never deleted at close", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		mkdirSync(r.promptsDir, { recursive: true });
		const mine = join(r.promptsDir, "mine.txt");
		writeFileSync(mine, "mi prompt");
		const result = await r.run({ task: "x", appendSystemPrompt: mine, name: "p" });
		const args = fake.requests.find((q) => q.method === "agent.start")?.params.args as string[];
		expect(args.slice(-2)).toEqual(["--append-system-prompt", mine]);
		expect(r.launches.live().find((x) => x.name === "p")?.promptFile).toBeUndefined();
		await r.close({ targets: ["p"] });
		expect(readFileSync(mine, "utf8")).toBe("mi prompt");
		expect(existsSync(join(r.promptsDir, `${result.paneId}.txt`))).toBe(false);
	});

	it("a relative path is judged as pi judges it — from the child's cwd: one that exists there is the user's file and travels as it came", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-prompt-cwd-"));
		tmpDirs.push(dir);
		writeFileSync(join(dir, "mine.txt"), "mi prompt");
		await r.run({ task: "x", appendSystemPrompt: "mine.txt", name: "p", cwd: dir });
		expect((fake.requests.find((q) => q.method === "agent.start")?.params.args as string[]).slice(-2)).toEqual(["--append-system-prompt", "mine.txt"]);
		expect(existsSync(join(r.promptsDir, `${fake.requests.find((q) => q.method === "agent.start")?.params.pane_id}.txt`))).toBe(false);
	});

	it("a write that fails undoes the launch and leaves no file: the tab closed, the record closed, no agent started", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		mkdirSync(r.promptsDir, { recursive: true });
		chmodSync(r.promptsDir, 0o500);
		try {
			await expect(r.run({ task: "x", appendSystemPrompt: "a\nb", name: "p" })).rejects.toThrow(/rollback/);
		} finally {
			chmodSync(r.promptsDir, 0o700);
		}
		expect(fake.requests.map((q) => q.method)).not.toContain("agent.start");
		expect(fake.requests.map((q) => q.method)).toContain("tab.close");
		expect(r.launches.live()).toEqual([]);
		expect(readdirSync(r.promptsDir)).toEqual([]);
	});

	it("a prompts dir that cannot be created fails the launch before anything is created — nothing asked of herdr, nothing left", async () => {
		fake = await startFakeHerdr();
		const blocker = join(mkdtempSync(join(tmpdir(), "herdr-prompts-block-")), "file");
		tmpDirs.push(dirname(blocker));
		writeFileSync(blocker, "not a dir");
		const r = rig(fake, {}, { promptsDir: join(blocker, "prompts") });
		await expect(r.run({ task: "x", appendSystemPrompt: "a\nb" })).rejects.toThrow(/appendSystemPrompt .*prompts/);
		expect(fake.requests.map((q) => q.method)).not.toContain("tab.create");
		expect(r.launches.live()).toEqual([]);
	});

	// The pane herdr 0.9.5 refused a multi-line argument in is a WORKTREE's: on that path too the dir is there before anything is asked of
	// herdr, the file takes the pane the creation answered (so after it, never before), and a failed setup takes it back with the worktree
	// and the record (NUT-187 × NUT-179: the worktree only because the call asks for it).
	it("a worktree launch with a long prompt: the prompts dir exists before worktree.create is asked, the file is written for the worktree's pane before the setup runs, and a failed setup removes it with the worktree", async () => {
		fake = await startFakeHerdr();
		const server = fake;
		const r = worktreeRig(fake);
		// One hook per method on the fake: the creation's reads the dir and scripts the setup that fails; the setup's first read finds the file.
		let paneId = "";
		let dirAtCreate: boolean | undefined;
		let fileAtSetup: string | undefined;
		server.after("worktree.create", (_req, reply) => {
			paneId = (reply.result as { root_pane: { pane_id: string } }).root_pane.pane_id;
			dirAtCreate = existsSync(r.promptsDir);
			server.scriptSetup(paneId, "FAIL", "__HERDR_SETUP_FAIL__");
		});
		server.after("pane.read", (req) => {
			if (req.params.pane_id !== paneId || fileAtSetup !== undefined) return;
			const file = join(r.promptsDir, `${paneId}.txt`);
			fileAtSetup = existsSync(file) ? readFileSync(file, "utf8") : "<absent>";
		});
		const text = "You are a worker.\n\n```js\nawait tools.herdr_send({ to: \"w1:p1\", text: \"x\" });\n```";
		const err = await rejection(r.run({ task: "x", cwd: r.repo, worktree: true, appendSystemPrompt: text, name: "p" }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(workspace \S+ · p\) — herdr_launch setup "npm ci" — failed[\s\S]*; worktree p removed \(branch p deleted\), workspace \S+ · p closed$/);
		expect(dirAtCreate).toBe(true);
		expect(fileAtSetup).toBe(text);
		expect(existsSync(join(r.promptsDir, `${paneId}.txt`))).toBe(false);
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String), force: true }]);
		expect(methods(fake)).not.toContain("agent.start");
		expect(r.launches.live()).toEqual([]);
	});
});

describe("herdr_launch: an appendSystemPrompt file goes through the guarded read (NUT-247)", () => {
	// Same read as taskRef (NUT-49): at most 64 KiB, readable UTF-8 — refused before anything is created, with or without a role.
	const bigOrBinary = async (content: Buffer): Promise<string> => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-prompt-guard-"));
		tmpDirs.push(dir);
		const file = join(dir, "prompt.md");
		writeFileSync(file, content);
		return file;
	};

	it("a 65 KiB file → refused naming the size, the limit and the path; nothing reaches herdr", async () => {
		const file = await bigOrBinary(Buffer.alloc(65 * 1024, 0x78));
		const server = fake!;
		const r = rig(server);
		const err = await rejection(r.run({ task: "x", appendSystemPrompt: file, name: "p" }));
		expect(err?.message).toBe(`herdr-tools: herdr_launch appendSystemPrompt — \`${file}\` is 65 KiB; the limit is 64 KiB — pass the essentials in the prompt`);
		expect(methods(server)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("a binary file → refused as not UTF-8 text, naming the path; nothing reaches herdr", async () => {
		const file = await bigOrBinary(Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x00, 0xfd]));
		await expect(rig(fake!).run({ task: "x", appendSystemPrompt: file, name: "p" })).rejects.toThrow(/^herdr-tools: herdr_launch appendSystemPrompt — `.*prompt\.md` is not UTF-8 text/);
		expect(methods(fake!)).toEqual([]);
	});

	it("a file under the limit still travels as it came, untouched", async () => {
		const file = await bigOrBinary(Buffer.from("\uFEFFmi prompt", "utf8"));
		await rig(fake!).run({ task: "x", appendSystemPrompt: file, name: "p" });
		const args = fake!.requests.find((q) => q.method === "agent.start")?.params.args as string[];
		expect(args.slice(-2)).toEqual(["--append-system-prompt", file]);
		expect(readFileSync(file, "utf8")).toBe("\uFEFFmi prompt");
	});
});

describe("herdr_launch: error labels", () => {
	// The shared validators (task.ts, piargs.ts) label their errors with the tool that asked: never herdr_dispatch from here.
	it("an invalid cwd → herdr_launch cwd, zero herdr requests", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ task: "x", cwd: "/no/such/dir" })).rejects.toThrow(/^herdr-tools: herdr_launch cwd — \/no\/such\/dir is not an existing directory$/);
		expect(methods(fake)).toEqual([]);
	});

	it("an unknown tier → herdr_launch tier (the pi-knob path), zero herdr requests", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ task: "x", tier: "bogus" })).rejects.toThrow(/^herdr-tools: herdr_launch tier — "bogus" unknown — valid: frontier\|standard\|fast$/);
		expect(methods(fake)).toEqual([]);
	});

	it("an unreadable taskRef → herdr_launch taskRef", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ taskRef: "/no/such/file.md" })).rejects.toThrow(/^herdr-tools: herdr_launch taskRef — unreadable \(\/no\/such\/file\.md\)/);
		expect(methods(fake)).toEqual([]);
	});

	it("a taskRef larger than 64 KiB → refused naming the size and the limit; nothing reaches herdr (NUT-49)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-taskref-"));
		tmpDirs.push(dir);
		const big = join(dir, "big.md");
		writeFileSync(big, "x".repeat(65 * 1024));
		await expect(r.run({ taskRef: big })).rejects.toThrow(`\`${big}\` is 65 KiB; the limit is 64 KiB — pass the essentials in task`);
		expect(methods(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("a binary taskRef → refused naming the encoding; nothing reaches herdr (NUT-49)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-taskref-"));
		tmpDirs.push(dir);
		const bin = join(dir, "task.bin");
		writeFileSync(bin, Buffer.alloc(2 * 1024, 0xff).fill(Buffer.from([0xff, 0xfe, 0x00])));
		await expect(r.run({ taskRef: bin })).rejects.toThrow(/^herdr-tools: herdr_launch taskRef — .*is not UTF-8 text/);
		expect(methods(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("a taskRef with NUL bytes (BOM-less UTF-16LE decodes as text with interleaved U+0000) → the same not-UTF-8 refusal; nothing reaches herdr (NUT-49)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-taskref-"));
		tmpDirs.push(dir);
		const utf16 = join(dir, "utf16.md");
		writeFileSync(utf16, Buffer.from("h\0o\0l\0a\n\0", "latin1"));
		await expect(r.run({ taskRef: utf16 })).rejects.toThrow(/^herdr-tools: herdr_launch taskRef — .*is not UTF-8 text/);
		expect(methods(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("a 63 KiB UTF-8 taskRef launches as today: its whole text is the task (NUT-49)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-taskref-"));
		tmpDirs.push(dir);
		const text = `${"palabra ".repeat(8950)}fin`.slice(0, 63 * 1024 - 3) + "fin";
		const ok = join(dir, "ok.md");
		writeFileSync(ok, text);
		const result = await r.run({ taskRef: ok, cwd: "/tmp" });
		expect(result.name).toBe("palabra-palabra-palabra");
		const sent = String(fake.requests.find((q) => q.method === "agent.prompt")?.params?.text);
		expect(sent.startsWith(text.trim())).toBe(true);
		expect(sent).toContain("fin");
	});

	it("a relative taskRef resolves against the launcher's cwd, not the agent's `cwd` (NUT-49)", async () => {
		fake = await startFakeHerdr();
		const launcher = mkdtempSync(join(tmpdir(), "herdr-launcher-"));
		const agent = mkdtempSync(join(tmpdir(), "herdr-agent-"));
		tmpDirs.push(launcher, agent);
		// The same name in both: the agent's cwd holds the decoy.
		mkdirSync(join(launcher, "docs"));
		mkdirSync(join(agent, "docs"));
		writeFileSync(join(launcher, "docs", "brief.md"), "Responde solo OK");
		writeFileSync(join(agent, "docs", "brief.md"), "DECOY desde el cwd del agente");
		const r = rig(fake, {}, { cwd: launcher });
		await r.run({ taskRef: "docs/brief.md", cwd: agent });
		const sent = String(fake.requests.find((q) => q.method === "agent.prompt")?.params?.text);
		expect(sent.startsWith("Responde solo OK")).toBe(true);
		expect(sent).not.toContain("DECOY");
	});

	it("topology given as whitespace → not given: no note, the default topology (lenient, as an absent one)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const result = await r.run({ task: "x", cwd: r.repo, topology: "  ", setupCommand: "none", worktree: true });
		expect(result).not.toHaveProperty("note");
		expect(result.text).not.toContain("topology se ignora");
		expect(fake.requests.find((q) => q.method === "worktree.create")?.params).toMatchObject({ label: result.name });
	});

	it("an unknown topology → named like the rest of the tools", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ task: "x", topology: "grid" })).rejects.toThrow(/^herdr-tools: herdr_launch topology "grid" — must be one of tab\|pane\|workspace$/);
		expect(methods(fake)).toEqual([]);
	});

	// The shared validators (launch.ts, piargs.ts) take the tool's name: from here it is never herdr_dispatch.
	it.each([
		["kind", { task: "x y z", kind: 3 }, /^herdr-tools: herdr_launch kind — must be an agent name \(received 3\)$/],
		["skills with kind ≠ pi", { task: "x y z", kind: "claude", skills: true }, /herdr_launch skills — only apply to kind "pi" \(asked: "claude"\): they are flags of the pi CLI\. Remove those params or use kind pi$/],
		["skills (a list naming nothing)", { task: "x y z", skills: ["zzz"] }, /^herdr-tools: herdr_launch skills — "zzz" not found \(looked up in .*\) — available: none; or pass a path$/],
		["extensions (a list naming nothing)", { task: "x y z", extensions: ["zzz"] }, /^herdr-tools: herdr_launch extensions — "zzz" not found \(looked up in .*\) — available: none; or pass a path$/],
	])("%s → herdr_launch, zero herdr requests", async (_label, args, message) => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run(args)).rejects.toThrow(message);
		expect(methods(fake)).toEqual([]);
	});
});

describe("herdr_launch: rollback", () => {
	it("workspace.create itself fails → nothing was created: nothing is closed, herdr's own error is rethrown as it came (no rollback claim), nothing stays live", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("workspace.create", { code: "workspace_create_failed", message: "cwd ilegible" });
		await expect(r.run({ task: "x", cwd: "/tmp", topology: "workspace" })).rejects.toThrow(/^herdr-tools: herdr workspace\.create: workspace_create_failed — cwd ilegible$/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "workspace.create"]);
		expect(r.launches.live()).toEqual([]);
	});
	it("agent.start fails in a workspace → it is closed, nothing stays, the error names the step and herdr's reason", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi binary not found" });
		await expect(r.run({ task: "x", cwd: "/tmp", topology: "workspace" })).rejects.toThrow(/^herdr-tools: herdr_launch rollback \(workspace (\S+) · pi\) — herdr agent\.start: agent_start_failed — pi binary not found; workspace \1 · pi closed$/);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String) }]);
		expect(r.launches.live()).toEqual([]);
	});

	// AC4: whatever the topology, nothing of the launch remains after a rollback. The error names topology, id AND
	// name in both halves (the model closes by name) — the same id twice, pinned with a backreference.
	it.each([
		["tab", "tab.close", "tab_id", (s: SessionSnapshot) => s.tabs.map((t) => t.tab_id)],
		["pane", "pane.close", "pane_id", (s: SessionSnapshot) => s.panes.map((p) => p.pane_id)],
	] as const)("agent.start fails in a %s → it is closed: no agent, no %s of the launch remains", async (topology, closeMethod, idParam, idsOf) => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi binary not found" });
		await expect(r.run({ task: "x", topology, cwd: "/tmp" })).rejects.toThrow(
			new RegExp(`^herdr-tools: herdr_launch rollback \\(${topology} (\\S+) · pi\\) — herdr agent\\.start: agent_start_failed — pi binary not found; ${topology} \\1 · pi closed$`),
		);
		const closes = fake.requests.filter((q) => q.method === closeMethod).map((q) => q.params);
		expect(closes).toEqual([{ [idParam]: expect.any(String) }]);
		expect(fake.requests.filter((q) => /\.(close|remove)$/.test(q.method)).map((q) => q.method)).toEqual([closeMethod]);
		const snapshot = await r.client.snapshot();
		expect(snapshot.agents.some((a) => a.name === "pi")).toBe(false);
		expect(idsOf(snapshot)).not.toContain(closes[0]?.[idParam]);
		expect(r.launches.live()).toEqual([]);
	});

	it("the close fails too → the error names both failures (topology, id and name in each), the record stays live and herdr_close by name closes it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi binary not found" });
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		await expect(r.run({ task: "x", cwd: "/tmp", topology: "workspace" })).rejects.toThrow(
			/^herdr-tools: herdr_launch rollback \(workspace (\S+) · pi\) — herdr agent\.start: agent_start_failed — pi binary not found; workspace \1 · pi ALSO failed to close: herdr workspace\.close: internal_error — boom — it is still this session's; close it with herdr_close$/,
		);
		const [record] = r.launches.live();
		expect(record).toMatchObject({ name: "pi", topology: "workspace", status: "live" });
		// The retry through herdr_close works (no force needed) and closes the record then.
		expect(await r.close({ targets: ["pi"] })).toBe(`pi closed (workspace ${record?.targetId})`);
		expect(fake.requests.filter((q) => q.method === "workspace.close")).toHaveLength(2);
		expect(r.launches.live()).toEqual([]);
	});

	it("agent.prompt fails → the tab the agent was opened in (the default) is closed too, never this session's workspace", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("agent.prompt", { code: "agent_prompt_failed", message: "prompt rechazado" });
		await expect(r.run({ task: "x", cwd: "/tmp" })).rejects.toThrow(/agent.prompt: agent_prompt_failed — prompt rechazado/);
		expect(methods(fake)).toContain("tab.close");
		expect(methods(fake)).not.toContain("workspace.close");
		expect(r.launches.live()).toEqual([]);
	});
});

// ---- #69: herdr created it, but its reply cannot be parsed ----

describe("herdr_launch: malformed creation reply (#69)", () => {
	/** The creation's reply as the fake built it (it ran: the workspace exists in herdr). */
	type Created = { result: { workspace: Record<string, unknown>; tab: Record<string, unknown>; root_pane: Record<string, unknown> } };

	it("workspace.create answers without any workspace_id → nothing is guessed or closed, the agent never starts, the record stays LIVE without a location and with the error in its note, the error says it is still this session's; herdr_close by name closes it (resolved by its label)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("workspace.create", (_req, reply) => {
			const { result } = reply as unknown as Created;
			const strip = (o: Record<string, unknown>) => {
				const { workspace_id: _gone, ...rest } = o;
				return rest;
			};
			return { result: { ...result, workspace: strip(result.workspace), tab: strip(result.tab), root_pane: strip(result.root_pane) } };
		});
		const err = await rejection(r.run({ task: "x", cwd: "/tmp", topology: "workspace" }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(workspace · pi\) — herdr workspace\.create — malformed reply \(workspace_id missing\): .*; workspace · pi NOT closed: the answer carried no id and it may still be in herdr — it is still this session's; close it with herdr_close$/);
		// Nothing was closed by a guess (the reply still carried a tab id and a pane id) and no agent was started in what may exist.
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "workspace.create"]);
		const leaked = (await r.client.snapshot()).workspaces.find((w) => w.label === "pi");
		expect(leaked).toBeDefined();
		expect(r.launches.live()).toEqual([expect.objectContaining({ name: "pi", topology: "workspace", targetId: "", paneId: "", tabId: "", workspaceId: "", status: "live", note: expect.stringContaining("herdr workspace.create — malformed reply (workspace_id missing)") })]);
		// The retry: herdr_close by name resolves what herdr labelled with it and closes it without force.
		expect(await r.close({ targets: ["pi"] })).toBe(`pi closed (workspace ${leaked?.workspace_id})`);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: leaked?.workspace_id }]);
		expect((await r.client.snapshot()).workspaces.some((w) => w.label === "pi")).toBe(false);
		expect(r.launches.live()).toEqual([]);
	});

	it("workspace.create answers with workspace_id but no tab / pane id → closed by the workspace id (the best available locator), nothing stays, the error names the step and what was closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("workspace.create", (_req, reply) => ({ result: { type: "workspace_created", workspace: (reply as unknown as Created).result.workspace } }));
		await expect(r.run({ task: "x", cwd: "/tmp", topology: "workspace" })).rejects.toThrow(
			/^herdr-tools: herdr_launch rollback \(workspace (w\d+) · pi\) — herdr workspace\.create — malformed reply \(expected workspace_created\.workspace \+ tab \+ root_pane\): .*; workspace \1 · pi closed$/,
		);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "workspace.create", "workspace.close"]);
		expect(fake.requests[3]?.params).toEqual({ workspace_id: expect.stringMatching(/^w\d+$/) });
		expect((await r.client.snapshot()).workspaces.some((w) => w.label === "pi")).toBe(false);
		expect(r.launches.live()).toEqual([]);
	});

	it("…and when that close fails too → the «ALSO failed to close» branch: the record keeps its location and stays live, herdr_close by name retries it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("workspace.create", (_req, reply) => ({ result: { type: "workspace_created", workspace: (reply as unknown as Created).result.workspace } }));
		fake.failOnce("workspace.close", { code: "internal_error", message: "boom" });
		await expect(r.run({ task: "x", cwd: "/tmp", topology: "workspace" })).rejects.toThrow(
			/^herdr-tools: herdr_launch rollback \(workspace (w\d+) · pi\) — herdr workspace\.create — malformed reply \(expected workspace_created\.workspace \+ tab \+ root_pane\): .*; workspace \1 · pi ALSO failed to close: herdr workspace\.close: internal_error — boom — it is still this session's; close it with herdr_close$/,
		);
		const [record] = r.launches.live();
		expect(record).toMatchObject({ name: "pi", topology: "workspace", status: "live" });
		expect(record?.targetId).toMatch(/^w\d+$/);
		expect(await r.close({ targets: ["pi"] })).toBe(`pi closed (workspace ${record?.targetId})`);
		expect(r.launches.live()).toEqual([]);
	});

	it("a tab launch whose tab.create answers without any tab_id (neither tab nor root_pane) → the workspace id is NOT used (it is this session's own workspace): nothing is closed, the record stays live with the error in its note", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("tab.create", (_req, reply) => {
			const { result } = reply as unknown as { result: { tab: Record<string, unknown>; root_pane: Record<string, unknown> } };
			const strip = ({ tab_id: _gone, ...rest }: Record<string, unknown>) => rest;
			return { result: { ...result, tab: strip(result.tab), root_pane: strip(result.root_pane) } };
		});
		const err = await rejection(r.run({ task: "x", topology: "tab", cwd: "/tmp" }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(tab · pi\) — herdr tab\.create — malformed reply \(tab_id missing\): .*; tab · pi NOT closed: .* — it is still this session's; close it with herdr_close$/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "tab.create"]);
		expect(r.launches.live()).toEqual([expect.objectContaining({ name: "pi", topology: "tab", targetId: "", status: "live" })]);
	});

	it("the id counts wherever the reply carries it: tab.create without tab.tab_id but with root_pane.tab_id → that tab is closed (the best available locator)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("tab.create", (_req, reply) => {
			const { result } = reply as unknown as { result: { tab: Record<string, unknown> } };
			const { tab_id: _gone, ...tab } = result.tab;
			return { result: { ...result, tab } };
		});
		const err = await rejection(r.run({ task: "x", topology: "tab", cwd: "/tmp" }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(tab (w\d+:t\d+) · pi\) — herdr tab\.create — malformed reply \(tab_id missing\): .*; tab \1 · pi closed$/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "tab.create", "tab.close"]);
		expect(r.launches.live()).toEqual([]);
	});

	// m4: the retry of an unlocated TAB record (the tests above cover a workspace and the pane below).
	it("an unlocated tab record: herdr_close by name closes the tab its label names in this session's workspace, without force; the record ends with it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("tab.create", (_req, reply) => {
			const { result } = reply as unknown as { result: { tab: Record<string, unknown>; root_pane: Record<string, unknown> } };
			const strip = ({ tab_id: _gone, ...rest }: Record<string, unknown>) => rest;
			return { result: { ...result, tab: strip(result.tab), root_pane: strip(result.root_pane) } };
		});
		await rejection(r.run({ task: "x", topology: "tab", cwd: "/tmp" }));
		const leaked = (await r.client.snapshot()).tabs.find((t) => t.label === "pi");
		expect(leaked).toMatchObject({ workspace_id: "w1" });
		expect(await r.close({ targets: ["pi"] })).toBe(`pi closed (tab ${leaked?.tab_id})`);
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: leaked?.tab_id }]);
		expect(r.launches.live()).toEqual([]);
	});

	// M1: the retry is not authorized by a label alone — only the kind the record's topology creates, where this session creates it.
	it("herdr_close of an unlocated record matches its label on its own kind only: a tab that merely carries the name is not closed for a workspace record, nor a tab of another workspace for a tab record", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const note = "herdr x.create — malformed reply (id missing): {}";
		const unlocated = (name: string, topology: "workspace" | "tab") => r.launches.markUnlocated(r.launches.add({ name, topology, cwd: "/tmp", createdAt: 0 }), note);
		unlocated("ws-rec", "workspace");
		unlocated("tab-rec", "tab");
		// Opened by hand: tabs labelled like the records — one in this session's workspace, one in another.
		await r.client.createTab({ cwd: "/tmp", label: "ws-rec", workspaceId: "w1" });
		await r.client.createTab({ cwd: "/tmp", label: "tab-rec", workspaceId: "w2" });
		const notFound = (name: string, nothing: string) => `${name} NOT closed — its creation answered malformed and left no id (${note}); ${nothing}: look for it with herdr_status and close it with force:true by its id — it is still this session's`;
		fake.requests.length = 0;
		expect((await r.close({ targets: ["ws-rec", "tab-rec"] })).split("\n")).toEqual([notFound("ws-rec", "no workspace carries its name"), notFound("tab-rec", "no tab of this workspace carries its name")]);
		expect(fake.requests.filter((q) => /\.close$/.test(q.method))).toEqual([]);
		expect((await r.client.snapshot()).tabs.filter((t) => t.label === "ws-rec" || t.label === "tab-rec")).toHaveLength(2);
		// A tab of THIS session's workspace under the tab record's label is the record's: closed, without force.
		const mine = await r.client.createTab({ cwd: "/tmp", label: "tab-rec", workspaceId: "w1" });
		expect(await r.close({ targets: ["tab-rec"] })).toBe(`tab-rec closed (tab ${mine.tabId})`);
		expect(r.launches.live().map((x) => x.name)).toEqual(["ws-rec"]);
		// Nothing of its own kind carries the last one's name and the model forces it: the record ends, naming the kind that was searched.
		expect(await r.close({ targets: ["ws-rec"], force: true })).toBe("ws-rec marked closed — no workspace carries its name and it was closed with force (closed by hand by its id?); name released");
		expect(r.launches.live()).toEqual([]);
	});

	// m1 + m4: the pane launch — no label to resolve it by, and a remedy that says so.
	it("a pane launch whose pane.split answers without pane_id → the remedy says to close it by hand by its id; herdr_close by name finds nothing (a split pane carries no label), closes nothing and keeps the record (the not-found branch)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("pane.split", (_req, reply) => {
			const { result } = reply as unknown as { result: { pane: Record<string, unknown> } };
			const { pane_id: _gone, ...pane } = result.pane;
			return { result: { ...result, pane } };
		});
		const err = await rejection(r.run({ task: "x", topology: "pane", cwd: "/tmp" }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(pane · pi\) — herdr pane\.split — malformed reply \(pane_id missing\): .*; pane · pi NOT closed: the answer carried no id and it may still be in herdr — it is still this session's; close it by hand: herdr_status \+ herdr_close with force:true by its id$/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "pane.split"]);
		const split = (await r.client.snapshot()).panes.find((p) => p.tab_id === "w1:t1" && !["w1:p1", "w1:p2"].includes(p.pane_id));
		expect(split).toBeDefined();
		expect(await r.close({ targets: ["pi"] })).toMatch(
			/^pi NOT closed — its creation answered malformed and left no id \(herdr pane\.split — malformed reply \(pane_id missing\): .*\); a pane carries no name \(nothing is looked up by it\): look for it with herdr_status and close it with force:true by its id — it is still this session's$/,
		);
		expect(fake.requests.filter((q) => /\.close$/.test(q.method))).toEqual([]);
		expect(r.launches.live()).toEqual([expect.objectContaining({ name: "pi", topology: "pane", targetId: "", status: "live" })]);
	});

	// m2: the remedy, followed — close it by id with force — ends the record too, or its name would stay reserved for the session.
	it("herdr_close by id with force of what an unlocated record left behind → closed, and the record ends with it (the name is free again); by name with force, when nothing carries it, the record ends too", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const note = "herdr pane.split — malformed reply (pane_id missing): {}";
		r.launches.markUnlocated(r.launches.add({ name: "pi", topology: "pane", cwd: "/tmp", createdAt: 0 }), note);
		const before = (await r.client.snapshot()).panes.map((p) => p.pane_id);
		const split = await r.client.splitPane({ targetPaneId: "w1:p1", direction: "right" });
		expect(before).not.toContain(split.paneId);
		expect(await r.close({ targets: [split.paneId], force: true })).toBe(`${split.paneId} closed (pane ${split.paneId}); pi marked closed (launched without an id: its creation answered malformed)`);
		expect(r.launches.live()).toEqual([]);
		// Nothing in herdr carries its name and the model forces its close: the record ends, like an opening whose target is gone.
		r.launches.markUnlocated(r.launches.add({ name: "otro", topology: "pane", cwd: "/tmp", createdAt: 0 }), note);
		expect(await r.close({ targets: ["otro"], force: true })).toBe("otro marked closed — a pane carries no name (nothing is looked up by it) and it was closed with force (closed by hand by its id?); name released");
		expect(r.launches.live()).toEqual([]);
		expect(fake.requests.filter((q) => /\.close$/.test(q.method)).map((q) => q.params)).toEqual([{ pane_id: split.paneId }]);
	});

	// m2, ending (a) for a tab: the candidates are the unlocated tab records, and only a tab of this session's workspace counts; with several, the label names the one that ends — or nothing is guessed.
	it("two unlocated tab records and a force close by tab id: a tab of another workspace ends nothing, a tab of this workspace no record is named by ends nothing, and one a record is named by ends that record; by name with force, the last one ends naming the kind searched", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const note = "herdr tab.create — malformed reply (tab_id missing): {}";
		for (const name of ["alfa", "beta"]) r.launches.markUnlocated(r.launches.add({ name, topology: "tab", cwd: "/tmp", createdAt: 0 }), note);
		// Opened by hand: in this session's workspace a tab labelled like one record and one labelled like none; in another workspace, one labelled like a record.
		const match = await r.client.createTab({ cwd: "/tmp", label: "beta", workspaceId: "w1" });
		const unnamed = await r.client.createTab({ cwd: "/tmp", label: "otro", workspaceId: "w1" });
		const elsewhere = await r.client.createTab({ cwd: "/tmp", label: "beta", workspaceId: "w2" });
		expect(await r.close({ targets: [elsewhere.tabId], force: true })).toBe(`${elsewhere.tabId} closed (tab ${elsewhere.tabId})`);
		expect(await r.close({ targets: [unnamed.tabId], force: true })).toBe(`${unnamed.tabId} closed (tab ${unnamed.tabId})`);
		expect(r.launches.live().map((x) => x.name)).toEqual(["alfa", "beta"]);
		expect(await r.close({ targets: [match.tabId], force: true })).toBe(`${match.tabId} closed (tab ${match.tabId}); beta marked closed (launched without an id: its creation answered malformed)`);
		expect(r.launches.live().map((x) => x.name)).toEqual(["alfa"]);
		expect(fake.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: elsewhere.tabId }, { tab_id: unnamed.tabId }, { tab_id: match.tabId }]);
		// Nothing of its kind carries the last one's name and the model forces it: the record ends, naming the kind that was searched.
		expect(await r.close({ targets: ["alfa"], force: true })).toBe("alfa marked closed — no tab of this workspace carries its name and it was closed with force (closed by hand by its id?); name released");
		expect(r.launches.live()).toEqual([]);
	});
});

describe("herdr_launch: close and status hints", () => {
	it("herdr_close by name closes it without force; a second close says it no longer exists (the record is closed once)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { name, workspaceId } = await r.run({ task: "x", cwd: "/tmp", topology: "workspace" });
		expect(await r.close({ targets: [name] })).toBe(`${name} closed (workspace ${workspaceId})`);
		expect(r.launches.live()).toEqual([]);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: workspaceId }]);
		// Idempotent: the second close finds no live record of this session and asks herdr — nothing is closed twice.
		expect(await r.close({ targets: [name] })).toMatch(new RegExp(`^${name} does not exist — workspaces: .*`));
		expect(fake.requests.filter((q) => q.method === "workspace.close")).toHaveLength(1);
	});

	it("herdr_close by name while the launch is still creating its workspace → no close reaches herdr with an empty target; it says it does not exist yet", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// Between `launches.add` and `markCreated` the record has no location: a close in that window must not reach herdr with "".
		let closing: Promise<string> | undefined;
		fake.after("workspace.create", () => {
			expect(r.launches.live()[0]).toMatchObject({ name: "lento", targetId: "" });
			closing = r.close({ targets: ["lento"] });
		});
		const result = await r.run({ name: "lento", cwd: "/tmp", topology: "workspace" });
		expect(await closing).toBe("lento does not exist in herdr yet — it is being created; retry");
		expect(fake.requests.filter((q) => /\.close$/.test(q.method)).map((q) => q.params)).toEqual([]);
		// The launch went on untouched: its record has its location now.
		expect(r.launches.live()[0]).toMatchObject({ name: "lento", targetId: result.workspaceId, status: "live" });
	});

	// R2: a child blocked when the prompt is submitted waits for a human — closing it would destroy the wait.
	it("agent.prompt refused with agent_blocked → nothing is sent, the agent and its workspace are KEPT, the result says so with the pane id", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("agent.start", (req) => fake!.setStatus(String(req.params.pane_id), "blocked"));
		const result = await r.run({ task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
		expect(result.blocked).toBe(true);
		expect(result.text).toBe(
			`Launched responde-solo in ${result.paneId} (workspace ${result.workspaceId} "responde-solo" · tab ${result.tabId} · cwd /tmp). WARNING: the task was NOT sent — herdr refused it with agent_blocked: responde-solo waits for a human's approval or input in ${result.paneId}. Decide there; once it is idle, pass it the task with herdr_send.`,
		);
		expect(fake.turnsOf(result.paneId)).toEqual([]);
		expect(methods(fake)).not.toContain("workspace.close");
		expect(r.launches.live()).toMatchObject([{ name: "responde-solo", status: "live" }]);
	});

	it("herdr_status marks it as launched by this session", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const { name, paneId } = await r.run({ task: "x", cwd: "/tmp" });
		const text = await r.status({ scope: paneId, lines: 0 });
		expect(text).toContain(`● ${name} pi ${paneId} idle`);
		expect(text).toContain("(launched by this session)");
	});
});

describe("herdr_launch: trailer", () => {
	it("the child carries this extension → the task gets the mailbox trailer, addressed to the orchestrator by name", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		withSelfExtension(r);
		await r.run({ task: "x", cwd: "/tmp" });
		const text = fake.requests.find((q) => q.method === "agent.prompt")?.params.text as string;
		// The fake's snapshot names this session's agent (w1:p1) `alpha`: the trailer addresses it by name.
		expect(text).toBe(`x\n\n---\n[herdr] Orchestrator: alpha — to ask, herdr_ask({ to: "alpha" }); to report without blocking, herdr_send({ to: "alpha" }). Answer briefly, only the answer.`);
	});

	// R1 (spec text over the v1 ledger ruling): with `extensions: true` nothing is injected, but the child inherits
	// this package from the user's settings — so it has the tools and the trailer goes all the same.
	it("extensions: true → nothing is injected (no self extension on disk either), and the trailer goes all the same", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "x", extensions: true });
		expect(withoutSession(fake.requests.find((q) => q.method === "agent.start")?.params.args as string[])).toEqual(["--no-skills", "--no-context-files"]); // no `-e`: nothing injected
		const text = fake.requests.find((q) => q.method === "agent.prompt")?.params.text as string;
		expect(text).toMatch(/^x\n\n---\n\[herdr\] Orchestrator: alpha — to ask, herdr_ask\(\{ to: "alpha" \}\)/);
	});

	// D1 (NUT-63): an explicit `extensions` list owns the list. The installed package is never appended behind a
	// dev build (pi refuses a tool registered twice and the child dies at start), so the child does not carry this
	// extension and the task gets no mailbox trailer. Two tests: the argv, then the prompt.
	it("extensions: [devPath] → the child's argv carries exactly the list: the installed package is not appended behind it", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// The installed package IS on disk: with `extensions` omitted it would be injected.
		withSelfExtension(r);
		const dev = join(dirname(r.selfDir), "dev-herdr", "index.ts");
		mkdirSync(dirname(dev), { recursive: true });
		writeFileSync(dev, "// dev build\n");
		await r.run({ task: "x", extensions: [dev] });
		expect(withoutSession(fake.requests.find((q) => q.method === "agent.start")?.params.args as string[])).toEqual(["--no-skills", "--no-extensions", "-e", dev, "--no-context-files"]);
	});

	it("extensions: [devPath] → the task has no mailbox trailer: the child does not carry this extension", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		withSelfExtension(r);
		const dev = join(dirname(r.selfDir), "dev-herdr", "index.ts");
		mkdirSync(dirname(dev), { recursive: true });
		writeFileSync(dev, "// dev build\n");
		await r.run({ task: "x", extensions: [dev] });
		expect(fake.requests.find((q) => q.method === "agent.prompt")?.params.text).toBe("x");
	});

	// D1 (NUT-63), the other side: a list that names this very file carries it — nothing is appended behind the list
	// and the child has the herdr tools anyway, so the task gets the mailbox trailer.
	it("extensions: [this very file] → the child's args carry exactly the list (nothing appended) and the task has the mailbox trailer", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		withSelfExtension(r);
		await r.run({ task: "x", extensions: [r.selfDir] });
		expect(withoutSession(fake.requests.find((q) => q.method === "agent.start")?.params.args as string[])).toEqual(["--no-skills", "--no-extensions", "-e", r.selfDir, "--no-context-files"]);
		const text = fake.requests.find((q) => q.method === "agent.prompt")?.params.text as string;
		expect(text).toMatch(/^x\n\n---\n\[herdr\] Orchestrator: alpha — to ask, herdr_ask\(\{ to: "alpha" \}\)/);
	});

	// Ruling #40, as in v1: without HERDR_PANE_ID the orchestrator has no address to put in the trailer.
	it("no HERDR_PANE_ID (not under herdr's pane) → no trailer", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake, { HERDR_PANE_ID: undefined });
		withSelfExtension(r);
		await r.run({ task: "x" });
		expect(fake.requests.find((q) => q.method === "agent.prompt")?.params.text).toBe("x");
	});
});

// ---- #59: the worktree, when the call asks for it (NUT-179: never by default) — the setup before the agent ----

/**
 * The git the launch asks: the repo of a cwd (its toplevel and its common dir), its default branch, whether a
 * branch exists, and the undo's `branch -d`. Never spawns git (the on-disk proof of the helpers is in
 * tests/worktree-helpers.test.ts). `commonDir` differs from `<repoRoot>/.git` inside a linked worktree.
 */
function fakeGit(state: { repoRoot?: string; linked?: string; commonDir?: string; base?: string; branches?: string[]; unmerged?: string[] }) {
	const calls: string[][] = [];
	const run: Git["run"] = async (args, opts) => {
		calls.push(args);
		const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
		const fail = (code: number, stderr = "") => ({ code, stdout: "", stderr });
		if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
			// A cwd under the linked worktree (when there is one) is answered with the worktree's own toplevel.
			if (state.linked && opts.cwd.startsWith(state.linked)) return ok(`${state.linked}\n`);
			return state.repoRoot && opts.cwd.startsWith(state.repoRoot) ? ok(`${state.repoRoot}\n`) : fail(128, "fatal: not a git repository");
		}
		if (args[0] === "rev-parse" && args[1] === "--path-format=absolute") return state.repoRoot ? ok(`${state.commonDir ?? `${state.repoRoot}/.git`}\n`) : fail(128);
		if (args[0] === "symbolic-ref") return state.base ? ok(`refs/remotes/origin/${state.base}\n`) : fail(1, "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref");
		if (args[0] === "show-ref") return state.branches?.includes(String(args.at(-1)).replace("refs/heads/", "")) ? ok() : fail(1);
		// `branch -d` runs where the extension runs it, in the repository (its main checkout). From anywhere else — in practice the
		// checkout `worktree.remove` just took — git never starts: 127 «directorio inexistente», as `gitRunner` reports it.
		if (args[0] === "branch" && args[1] === "-d") {
			if (!state.repoRoot || !opts.cwd.startsWith(state.repoRoot)) return fail(127, `directory does not exist: ${opts.cwd}`);
			const branch = String(args[2]);
			return state.unmerged?.includes(branch) ? fail(1, `error: the branch '${branch}' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D ${branch}'\n`) : ok(`Eliminada branch ${branch} (era 202e828).\n`);
		}
		return fail(1, `unexpected git ${args.join(" ")}`);
	};
	return { run, calls };
}

interface WorktreeRig extends Rig {
	git: ReturnType<typeof fakeGit>;
	/** A scratch repository: a real directory (the lockfile detection reads it) with a `package-lock.json` unless asked otherwise. */
	repo: string;
}

const WORKTREES_HOME = join(process.env.HOME ?? "/home/u", ".local", "share", "herdr", "worktrees");
/** The convention path nests under the REPOSITORY's name (its common dir's parent), never a linked worktree's. */
const worktreesPath = (repoName: string, name: string) => join(WORKTREES_HOME, repoName, name);

function worktreeRig(server: FakeHerdr, gitState: Parameters<typeof fakeGit>[0] = {}, env: Record<string, string | undefined> = {}, opts: { lockfile?: boolean } = {}): WorktreeRig {
	const repo = mkdtempSync(join(tmpdir(), "herdr-launch-repo-"));
	tmpDirs.push(repo);
	if (opts.lockfile !== false) writeFileSync(join(repo, "package-lock.json"), "{}\n");
	const git = fakeGit({ repoRoot: repo, base: "main", ...gitState });
	// The setup's wait polls on a clock that only `sleep` advances: the 5 s cap costs the test nothing.
	const clock = { t: 0 };
	const r = rig(server, env, { git, setupTimeoutMs: 5_000, setupClock: { now: () => clock.t, sleep: async (ms) => void (clock.t += ms), pollMs: 250 } });
	return { ...r, git, repo };
}

/** The setup typed into the worktree's pane and the first poll of its wait (NUT-57: the clean lines are read, the server is not asked to match): send_text → enter → pane.read, in that pane. */
function setupRequests(server: FakeHerdr, paneId: string) {
	return server.requests.filter((q) => (q.method === "pane.send_text" || q.method === "pane.read") && q.params.pane_id === paneId);
}

/** The error a launch rejected with (undefined when it did not), to read its message. */
function rejection(p: Promise<unknown>): Promise<HerdrToolsError | undefined> {
	return p.then(
		() => undefined,
		(e: unknown) => e as HerdrToolsError,
	);
}

/**
 * Scripts the setup's outcome in the pane herdr opens for the worktree the fake creates: the pane id is
 * read from the `worktree.create` reply (`after` hook), never assumed, and scripted before the client
 * can send the typed line (the hook runs before the reply reaches the socket). `never` scripts nothing:
 * the fake prints no sentinel unless told to. Resolves the pane id.
 */
function scriptSetupInCreatedPane(server: FakeHerdr, outcome: "OK" | "FAIL" | "never", output?: string): Promise<string> {
	const pane = new Promise<string>((resolve) => {
		server.after("worktree.create", (_req, reply) => resolve((reply.result as { root_pane: { pane_id: string } }).root_pane.pane_id));
	});
	if (outcome !== "never") void pane.then((paneId) => server.scriptSetup(paneId, outcome, output));
	return pane;
}

describe("herdr_launch: the worktree when asked (#59, NUT-179)", () => {
	it("cwd in a git repo with a lockfile → worktree.create at the convention path under the repo's name, on branch <name> from origin/HEAD → the setup in its pane → agent.start; the result's cwd is the worktree (AC1)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const pane = scriptSetupInCreatedPane(fake, "OK", "added 1 package");
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, worktree: true });
		const path = worktreesPath(basename(r.repo), "responde-solo");
		expect(result).toMatchObject({ name: "responde-solo", cwd: path, branch: "responde-solo", setup: "npm ci" });
		expect(result).not.toHaveProperty("note");
		expect(result.text).toContain('Setup "npm ci" finished OK before the start.');
		expect(result.text).not.toContain("topology se ignora");
		const order = methods(fake).filter((m) => ["worktree.create", "pane.send_text", "pane.read", "agent.start"].includes(m));
		expect(order).toEqual(["worktree.create", "pane.send_text", "pane.read", "agent.start"]);
		expect(fake.requests.find((q) => q.method === "worktree.create")?.params).toEqual({
			cwd: r.repo,
			branch: "responde-solo",
			base: "main",
			path,
			label: "responde-solo",
			focus: false,
			trust_repository: true,
		});
		expect(await pane).toBe(result.paneId);
		const setup = setupRequests(fake, result.paneId);
		expect(setup[0]?.params).toEqual({ pane_id: result.paneId, text: "npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL" });
		expect(setup[1]?.params).toEqual({ pane_id: result.paneId, source: "recent_unwrapped", lines: rawWindowFor(SETUP_LINES), strip_ansi: true, format: "text" });
		expect(methods(fake)).not.toContain("workspace.create");
		expect(r.git.calls.map((c) => c.join(" "))).toEqual(["rev-parse --show-toplevel", "rev-parse --path-format=absolute --git-common-dir", "symbolic-ref refs/remotes/origin/HEAD", "show-ref --verify --quiet refs/heads/responde-solo"]);
		expect(r.launches.live()[0]).toMatchObject({ name: "responde-solo", topology: "workspace", targetId: result.workspaceId, cwd: path, branch: "responde-solo" });
	});

	// D28 (NUT-175), pinned: a worktree always lives in a workspace of herdr's own, whatever `topology` says.
	it.each(["tab", "pane", "workspace"] as const)("topology %s passed with a worktree → ignored and said in a note; the worktree's own workspace is created, never a tab, a split or a workspace.create", async (topology) => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "x", cwd: r.repo, topology, worktree: true });
		expect(result.note).toBe("topology is ignored: the worktree lives in a herdr workspace of its own");
		expect(result.text).toContain("topology is ignored: the worktree lives in a herdr workspace of its own.");
		expect(methods(fake)).toContain("worktree.create");
		expect(methods(fake)).not.toContain("tab.create");
		expect(methods(fake)).not.toContain("pane.split");
		expect(methods(fake)).not.toContain("workspace.create");
		expect(r.launches.live()[0]).toMatchObject({ name: result.name, topology: "workspace", targetId: result.workspaceId, workspaceId: result.workspaceId, cwd: result.cwd, branch: result.name });
		expect(result.text).toContain(`(workspace ${result.workspaceId} "${result.name}" · tab ${result.tabId}`);
	});

	it("`label` passed with a worktree → ignored and said in a note (there the label is the agent's name)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "x", cwd: r.repo, label: "review 1", worktree: true });
		expect(result.note).toBe("label is ignored: in a worktree the label is the agent's name");
		expect(fake.requests.find((q) => q.method === "worktree.create")?.params).toMatchObject({ label: result.name });
	});

	it("`label` and `topology` passed with a worktree → one note says both are ignored", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "y", cwd: r.repo, label: "review 2", topology: "tab", worktree: true });
		expect(result.note).toBe("topology is ignored: the worktree lives in a herdr workspace of its own; label is ignored: in a worktree the label is the agent's name");
	});

	it("cwd inside a linked worktree → refused before anything is created, with the fix: the main checkout or worktree:false (#94)", async () => {
		fake = await startFakeHerdr();
		// A linked worktree: its toplevel is its own directory, its common dir is the main checkout's `.git`.
		const main = mkdtempSync(join(tmpdir(), "herdr-launch-main-"));
		tmpDirs.push(main);
		const linked = join(main, "linked");
		mkdirSync(linked);
		const r = worktreeRig(fake, { repoRoot: main, linked, commonDir: join(main, ".git") });
		const err = await rejection(r.run({ task: "x", cwd: linked, setupCommand: "none", worktree: true }));
		expect(err?.message).toBe(
			`herdr-tools: herdr_launch worktree — ${linked} is a linked worktree (${linked}) and herdr does not create a worktree from another (linked_worktree_source); launch from the main checkout (${main}) or pass worktree:false`,
		);
		expect(fake.requests.map((q) => q.method)).not.toContain("workspace.create");
		expect(fake.requests.map((q) => q.method)).not.toContain("worktree.create");
		expect(r.launches.live()).toEqual([]);
	});

	it("base: origin/HEAD names another branch → worktree.create.base is it", async () => {
		fake = await startFakeHerdr();
		const develop = worktreeRig(fake, { base: "develop" });
		await develop.run({ task: "x", cwd: develop.repo, setupCommand: "none", worktree: true });
		expect(fake.requests.find((q) => q.method === "worktree.create")?.params.base).toBe("develop");
	});

	it("base: no origin/HEAD → \"main\"", async () => {
		fake = await startFakeHerdr();
		const noHead = worktreeRig(fake, { base: undefined });
		await noHead.run({ task: "x", cwd: noHead.repo, setupCommand: "none", worktree: true });
		expect(fake.requests.find((q) => q.method === "worktree.create")?.params.base).toBe("main");
	});

	it("worktree: false → a normal launch in cwd with the default topology, a tab of this session's workspace; git is never asked (AC2)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, worktree: false });
		expect(methods(fake).slice(0, 4)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: r.repo, label: "responde-solo", workspace_id: "w1", focus: false });
		expect(result).toMatchObject({ cwd: r.repo });
		expect(result).not.toHaveProperty("branch");
		expect(result).not.toHaveProperty("setup");
		expect(r.git.calls).toEqual([]);
	});

	// NUT-179 (D7: the presets are the rule, a raw launch the exception): the key absent is `false` — nothing is created by surprise, git is never asked.
	it("no `worktree` key, cwd in a git repo → a tab of this session's workspace, never a worktree: no worktree.create, no branch, no workspace of its own (herdr's workspaces are the same before and after), git never asked (NUT-179)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const workspaces = (): string[] => fake!.snapshot().workspaces.map((w) => w.workspace_id);
		const before = workspaces();
		const result = await r.run({ task: "responde solo OK", cwd: r.repo });
		expect(methods(fake).slice(0, 4)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start"]);
		expect(fake.requests[2]?.params).toEqual({ cwd: r.repo, label: "responde-solo", workspace_id: "w1", focus: false });
		expect(methods(fake)).not.toContain("worktree.create");
		expect(methods(fake)).not.toContain("workspace.create");
		expect(workspaces()).toEqual(before);
		expect(result).toMatchObject({ name: "responde-solo", workspaceId: "w1", cwd: r.repo });
		expect(result).not.toHaveProperty("branch");
		expect(result).not.toHaveProperty("setup");
		expect(result).not.toHaveProperty("note");
		expect(r.git.calls).toEqual([]);
		expect(r.launches.live()[0]).toMatchObject({ name: "responde-solo", topology: "tab", workspaceId: "w1" });
		expect(r.launches.live()[0]).not.toHaveProperty("branch");
	});

	// The advice is new wording (NUT-179): without the key there is no worktree, so the fix is to ask for one.
	it("setupCommand without worktree: true → validation error before any effect, advising worktree: true (NUT-179)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		await expect(r.run({ task: "x", cwd: r.repo, setupCommand: "npm ci" })).rejects.toThrow(/^herdr-tools: herdr_launch setupCommand "npm ci" — only applies with a worktree \(pass worktree:true to launch in one\)$/);
		expect(methods(fake)).toEqual([]);
		expect(r.git.calls).toEqual([]);
	});

	// NUT-48: pi exits at start on an unknown provider or an ambiguous id — the launch would answer «launched» over an agent already gone. The model is resolved through pi's registry first, like every other bad value.
	describe("herdr_launch: `model` is resolved through pi's model registry before anything is created", () => {
		const KNOWN = "acme/one, acme/two, other/two, p/m, q/n";

		it("an unknown provider → refusal naming the model and the known ones; no tab, no agent, no record", async () => {
			fake = await startFakeHerdr();
			const r = rig(fake);
			await expect(r.run({ task: "x", cwd: "/tmp", model: "nope/xyz" })).rejects.toThrow(new RegExp(`^herdr-tools: herdr_launch model — nope/xyz is not known to pi: unknown provider "nope" \\(known: ${KNOWN}\\) — nothing was launched$`));
			expect(methods(fake)).toEqual([]);
			expect(r.launches.live()).toEqual([]);
		});

		it("a known provider with an id it does not carry → refused; the refusal names who carries the id, or says it is nowhere (known: the first few)", async () => {
			fake = await startFakeHerdr();
			const r = rig(fake);
			await expect(r.run({ task: "x", cwd: "/tmp", model: "acme/m" })).rejects.toThrow(`herdr-tools: herdr_launch model — acme/m is not known to pi: unknown id "m" for provider "acme" — the id "m" is carried by p: write p/m (known: ${KNOWN}) — nothing was launched`);
			await expect(r.run({ task: "x", cwd: "/tmp", model: "acme/zzz" })).rejects.toThrow(new RegExp(`^herdr-tools: herdr_launch model — acme/zzz is not known to pi: unknown id "zzz" for provider "acme" \\(known: ${KNOWN}\\) — nothing was launched$`));
			expect(methods(fake)).toEqual([]);
		});

		// The hint compares the way pi does (lowercased) and names the carriers as the registry spells them.
		it("an id the provider does not carry is found on another provider whatever the case: the hint names it as the registry spells it", async () => {
			fake = await startFakeHerdr();
			const r = rig(fake, {}, { modelRegistry: fakeRegistry(["P/ONE", "acme/two"]) });
			await expect(r.run({ task: "x", cwd: "/tmp", model: "acme/one" })).rejects.toThrow(`herdr-tools: herdr_launch model — acme/one is not known to pi: unknown id "one" for provider "acme" — the id "one" is carried by P: write P/ONE (known: P/ONE, acme/two) — nothing was launched`);
			await expect(r.run({ task: "x", cwd: "/tmp", model: "TWO" })).rejects.toThrow(`herdr-tools: herdr_launch model — "TWO" is not a \`provider/id\` pair — the id "TWO" is carried by acme: write provider/id — nothing was launched`);
			expect(methods(fake)).toEqual([]);
		});

		it("not a `provider/id` pair → refused, naming who carries the bare id", async () => {
			fake = await startFakeHerdr();
			const r = rig(fake);
			await expect(r.run({ task: "x", cwd: "/tmp", model: "two" })).rejects.toThrow(/^herdr-tools: herdr_launch model — "two" is not a `provider\/id` pair — the id "two" is carried by acme, other: write provider\/id — nothing was launched$/);
			expect(methods(fake)).toEqual([]);
		});

		it("a model the registry knows → launched as before, `--model` on the argv as given", async () => {
			fake = await startFakeHerdr();
			const r = rig(fake);
			const result = await r.run({ task: "build x", cwd: "/tmp", model: "acme/one" });
			expect(withoutSession(fake.requests.find((q) => q.method === "agent.start")?.params.args as string[])).toEqual(["--no-skills", "--no-extensions", "--no-context-files", "--model", "acme/one"]);
			expect(r.launches.live().map((rec) => rec.name)).toEqual(["build"]);
			expect(result.blocked).toBe(false);
		});

		// pi's command line lowercases both before it resolves (`resolveCliModel`): `ACME/one` and `acme/ONE` start a child. The registry itself is exact — the compare is the launch's.
		it.each(["ACME/one", "acme/ONE", "ACME/ONE"])("%s → launched: provider and id are compared lowercased against an exact registry", async (model) => {
			fake = await startFakeHerdr();
			const r = rig(fake);
			await r.run({ task: "build x", cwd: "/tmp", model });
			expect(withoutSession(fake.requests.find((q) => q.method === "agent.start")?.params.args as string[]).slice(-2)).toEqual(["--model", model]);
			expect(r.launches.live().map((rec) => rec.name)).toEqual(["build"]);
		});

		it("with worktree: true the refusal comes first: no git call, no worktree", async () => {
			fake = await startFakeHerdr();
			const r = worktreeRig(fake);
			await expect(r.run({ task: "x", cwd: r.repo, worktree: true, model: "nope/xyz" })).rejects.toThrow(/is not known to pi.*nothing was launched$/);
			expect(methods(fake)).toEqual([]);
			expect(r.git.calls).toEqual([]);
		});
	});

	it("a branch <name> already exists → branch, directory, label and agent name are <name>-2 (AC3)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake, { branches: ["responde-solo"] });
		await r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "none", worktree: true });
		const created = fake.requests.find((q) => q.method === "worktree.create")?.params;
		expect(created).toMatchObject({ branch: "responde-solo-2", path: worktreesPath(basename(r.repo), "responde-solo-2"), label: "responde-solo-2" });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params.name).toBe("responde-solo-2");
		expect(r.git.calls.filter((c) => c[0] === "show-ref").map((c) => c.at(-1))).toEqual(["refs/heads/responde-solo", "refs/heads/responde-solo-2"]);
	});

	// NUT-181: pi runs sibling tool calls in parallel; a worktree's name is resolved through awaited git calls, so two launches with one slug
	// both found it free — the second died at agent.start and rolled back the FIRST one's worktree. The name is now reserved one launch at a time.
	it("two worktree launches with one slug in parallel, git answering a macrotask later each call → parallel and parallel-2, two branches, two worktrees, no undo", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const run = r.git.run;
		r.git.run = async (args, opts) => {
			await tick(); // the fake's own timer, not a wait: git answers one macrotask later, as the test's title says
			return run(args, opts);
		};
		const args = { task: "parallel", cwd: r.repo, setupCommand: "none", worktree: true } as const;
		const [first, second] = await Promise.all([r.run(args), r.run(args)]);
		expect([first.name, second.name].sort()).toEqual(["parallel", "parallel-2"]);
		for (const result of [first, second]) {
			expect(fake.requests.find((q) => q.method === "worktree.create" && q.params.branch === result.name)?.params).toMatchObject({ path: worktreesPath(basename(r.repo), result.name), label: result.name });
			expect(fake.requests.find((q) => q.method === "agent.start" && q.params.name === result.name)?.params.pane_id).toBe(result.paneId);
		}
		expect(fake.requests.filter((q) => q.method === "worktree.create")).toHaveLength(2);
		expect(fake.requests.filter((q) => q.method === "agent.start")).toHaveLength(2);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(r.launches.live().map((rec) => rec.branch).sort()).toEqual(["parallel", "parallel-2"]);
	});

	it("two worktree launches with one EXPLICIT name in parallel → one worktree.create; the second is a validation error naming the `-2`, no undo", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const run = r.git.run;
		r.git.run = async (args, opts) => {
			await tick(); // the fake's own timer, not a wait: git answers one macrotask later, as the test's title says
			return run(args, opts);
		};
		const args = { task: "x", name: "same", cwd: r.repo, setupCommand: "none", worktree: true } as const;
		const [first, second] = await Promise.allSettled([r.run(args), r.run(args)]);
		expect(first.status).toBe("fulfilled");
		expect(second.status).toBe("rejected");
		if (second.status === "rejected") expect(second.reason?.message).toMatch(/^herdr-tools: herdr_launch name "same" — a live agent with that name already exists; try "same-2"$/);
		expect(fake.requests.filter((q) => q.method === "worktree.create").map((q) => q.params.branch)).toEqual(["same"]);
		expect(fake.requests.filter((q) => q.method === "agent.start")).toHaveLength(1);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(r.launches.live().map((rec) => rec.name)).toEqual(["same"]);
	});

	it("the setup never prints its final line → at the cap everything is undone (worktree.remove WITH force — the agent was never started — then branch -d) and the error says so (AC4)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		await expect(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true })).rejects.toThrow(/^herdr-tools: herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_launch setup "npm ci" — did not finish within 5\.0 s \(pane \S+\); pane output:[\s\S]*; worktree responde-solo removed \(branch responde-solo deleted\), workspace \1 · responde-solo closed$/);
		expect(methods(fake)).not.toContain("agent.start");
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String), force: true }]);
		expect(r.git.calls.at(-1)).toEqual(["branch", "-d", "responde-solo"]);
		expect(r.launches.live()).toEqual([]);
	});

	// NUT-151 (D2): on a repo herdr did not know, `worktree.create` opens the repository's workspace first (the fake does so with
	// `repoWorkspace: true`); the record learns its id by diffing the snapshots around the creation, and the undo closes it
	// only if nothing lives in it. Never the worktree's own workspace.
	const REPO_WS_OPENED = { repoWorkspace: true } as const;

	it("the repository's workspace, bare → the undo closes it too after the worktree; the error names it, distinct from the worktree's own (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "FAIL", "__HERDR_SETUP_FAIL__");
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		const m = err?.message.replace(/^herdr-tools: /, "").match(/^herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_launch setup "npm ci" — failed[\s\S]*; worktree responde-solo removed \(branch responde-solo deleted\); workspace (\S+) \(the repo's\) closed, workspace \1 · responde-solo closed$/);
		expect(m).not.toBeNull();
		const [, wtWs, repoWs] = m!;
		expect(repoWs).not.toBe(wtWs);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: repoWs }]);
		expect(r.launches.live()).toEqual([]);
	});

	it("the snapshot is refused at the undo → the repository's workspace stays, the error says why, no workspace.close (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		// The fifth snapshot is the undo's: the launch's, the one after the creation, the setup's (herdr_run: the pane, then its first poll), then this one.
		let snapshots = 0;
		fake.after("session.snapshot", () => (++snapshots === 5 ? { error: { code: "internal_error", message: "boom" } } : undefined));
		void scriptSetupInCreatedPane(fake, "FAIL", "__HERDR_SETUP_FAIL__");
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message.replace(/^herdr-tools: /, "")).toMatch(/^herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_launch setup "npm ci" — failed[\s\S]*; worktree responde-solo removed \(branch responde-solo deleted\); workspace (\S+) \(the repo's\) kept — herdr session\.snapshot: internal_error — boom, workspace \1 · responde-solo closed$/);
		expect(methods(fake)).not.toContain("workspace.close");
	});

	// M2: the fresh workspace counts only when it is labelled like the repository — on both paths.
	const relabelTheFreshWorkspace = (server: FakeHerdr, onCall: number, repoName: string): void => {
		let snapshots = 0;
		server.after("session.snapshot", (_req, reply) => {
			if (++snapshots !== onCall) return;
			const result = reply.result as { snapshot: import("../src/herdr-types.ts").SessionSnapshot };
			const snapshot = { ...result.snapshot, workspaces: result.snapshot.workspaces.map((w) => (w.label === repoName ? { ...w, label: "other" } : w)) };
			return { result: { ...result, snapshot } };
		});
	};

	it("a fresh workspace under another label is not the repository's → nothing on the record, nothing is ever closed (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		relabelTheFreshWorkspace(fake, 2, basename(r.repo));
		void scriptSetupInCreatedPane(fake, "OK");
		await r.run({ task: "responde solo OK", cwd: r.repo, worktree: true });
		expect(r.launches.live()).toHaveLength(1);
		expect(r.launches.live()[0].repoWorkspaceId).toBeUndefined();
		expect(methods(fake)).not.toContain("workspace.close");
		expect((await r.client.snapshot()).workspaces.map((w) => w.label)).toContain(basename(r.repo)); // it stays, under its real label
	});

	it("`worktree.create` fails and the fresh workspace is under another label → herdr's error as it came, that workspace stays (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		fake.failWorktreeCreate("worktree_create_failed", "git died");
		relabelTheFreshWorkspace(fake, 2, basename(r.repo));
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message).toMatch(/^herdr-tools: herdr worktree\.create: worktree_create_failed — git died$/);
		expect(methods(fake)).not.toContain("workspace.close");
		expect(r.launches.live()).toEqual([]);
		expect((await r.client.snapshot()).workspaces.map((w) => w.label)).toContain(basename(r.repo)); // it stays, under its real label
	});

	it("`worktree.create` fails after herdr opened the repository's workspace → the undo closes it (bare) and the error says so; nothing else was created (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		fake.failWorktreeCreate("worktree_create_failed", "git died");
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(workspace · responde-solo\) — herdr worktree\.create: worktree_create_failed — git died; workspace (w\d+) \(the repo's\) closed$/);
		const repoWs = err?.message.match(/workspace (w\d+) \(the repo's\) closed/)?.[1];
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: repoWs }]);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(r.launches.live()).toEqual([]);
	});

	// NUT-177 (#69 through `worktree.create`): the creation RAN — the worktree's workspace, the branch and the repository's workspace all exist — but its
	// answer cannot be parsed. The undo locates the worktree by the id the reply carried, removes it (its branch from the repository's root), and
	// learns the repository's workspace like after a parsed creation: closed when nothing lives in it, kept when something does. One pair.
	/** The reply loses its type — every id still in place: the shape check fails, the ids are carried (#69). */
	const untypeTheWorktreeReply = (server: FakeHerdr): void => {
		server.after("worktree.create", (_req, reply) => {
			const { result } = reply as unknown as { result: Record<string, unknown> };
			return { result: { ...result, type: "workspace_created" } };
		});
	};
	/** From the moment the repository's workspace exists, its pane is not bare: `status` is what herdr reports once something runs there. */
	const repoPaneReports = (server: FakeHerdr, repoName: string, status: AgentStatus): void => {
		server.after("session.snapshot", (_req, reply) => {
			const result = reply.result as { snapshot: SessionSnapshot };
			const repoWs = result.snapshot.workspaces.find((w) => w.label === repoName)?.workspace_id;
			if (repoWs === undefined) return;
			const panes = result.snapshot.panes.map((p) => (p.workspace_id === repoWs ? { ...p, agent_status: status } : p));
			return { result: { ...result, snapshot: { ...result.snapshot, panes } } };
		});
	};

	it("`worktree.create` answers malformed, the repository's workspace bare → the worktree is removed (its branch from the repo's root) and the repository's workspace closed; the error names both, nothing stays (NUT-177)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		untypeTheWorktreeReply(fake);
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		const m = err?.message.replace(/^herdr-tools: /, "").match(/^herdr_launch rollback \(workspace (w\d+) · responde-solo\) — herdr worktree\.create — malformed reply \(expected worktree_created\.workspace \+ tab \+ root_pane \+ worktree\): .*; worktree responde-solo removed \(branch responde-solo deleted\); workspace (w\d+) \(the repo's\) closed, workspace \1 · responde-solo closed$/);
		expect(m).not.toBeNull();
		const [, wtWs, repoWs] = m!;
		expect(repoWs).not.toBe(wtWs);
		// The undo's order: the snapshot that learns the repository's workspace, the worktree's removal, the one that judges it bare, its close.
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "worktree.create", "session.snapshot", "worktree.remove", "session.snapshot", "workspace.close"]);
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: wtWs }]);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: repoWs }]);
		expect(r.git.calls.at(-1)).toEqual(["branch", "-d", "responde-solo"]);
		expect(r.launches.live()).toEqual([]);
		const labels = (await r.client.snapshot()).workspaces.map((w) => w.label);
		expect(labels).not.toContain(basename(r.repo));
		expect(labels).not.toContain("responde-solo");
	});

	it("…and with something living in the repository's workspace → the worktree is removed all the same, that workspace stays and the error says why; no workspace.close (NUT-177)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		untypeTheWorktreeReply(fake);
		repoPaneReports(fake, basename(r.repo), "working");
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message.replace(/^herdr-tools: /, "")).toMatch(/^herdr_launch rollback \(workspace (w\d+) · responde-solo\) — herdr worktree\.create — malformed reply \(expected worktree_created\.workspace \+ tab \+ root_pane \+ worktree\): .*; worktree responde-solo removed \(branch responde-solo deleted\); workspace (w\d+) \(the repo's\) kept — a pane with something running \(\2:p1\), workspace \1 · responde-solo closed$/);
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "worktree.create", "session.snapshot", "worktree.remove", "session.snapshot"]);
		expect(r.git.calls.at(-1)).toEqual(["branch", "-d", "responde-solo"]);
		expect(r.launches.live()).toEqual([]);
		const labels = (await r.client.snapshot()).workspaces.map((w) => w.label);
		expect(labels).toContain(basename(r.repo)); // it stays, under its label
		expect(labels).not.toContain("responde-solo");
	});

	it("the snapshot after the creation is refused → no repo workspace on the record, nothing else happens; the launch goes on (NUT-151)", async () => {
		fake = await startFakeHerdr(REPO_WS_OPENED);
		const r = worktreeRig(fake);
		let snapshots = 0;
		// The second snapshot is the one after the creation (the first is the launch's own, before).
		fake.after("session.snapshot", () => (++snapshots === 2 ? { error: { code: "internal_error", message: "boom" } } : undefined));
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, worktree: true });
		expect(result.name).toBe("responde-solo");
		expect(r.launches.live()).toHaveLength(1);
		expect(r.launches.live()[0].repoWorkspaceId).toBeUndefined();
	});

	it("the setup prints FAIL → the error carries the END of the pane's output, the undo forces, no agent.start (AC4)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "FAIL", "❯ npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL\nnpm error code E404\nnpm error 404 Not Found\n__HERDR_SETUP_FAIL__\n❯");
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message.replace(/^herdr-tools: /, "")).toMatch(/^herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_launch setup "npm ci" — failed \(FAIL in pane \S+\); pane output:\n❯ npm ci && printf[\s\S]*npm error code E404\nnpm error 404 Not Found\n__HERDR_SETUP_FAIL__[\s\S]*; worktree responde-solo removed \(branch responde-solo deleted\), workspace \1 · responde-solo closed$/);
		expect(methods(fake)).not.toContain("agent.start");
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String), force: true }]);
		expect(r.launches.live()).toEqual([]);
	});

	it("a long failing output is quoted by its end only (SETUP_OUTPUT_TAIL_CHARS)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		// Longer than the tail: the quoted end is cut to a line start.
		const noise = Array.from({ length: 400 }, (_, i) => `línea ruidosa ${i} ${"x".repeat(100)}`).join("\n");
		void scriptSetupInCreatedPane(fake, "FAIL", `${noise}\n__HERDR_SETUP_FAIL__`);
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		const quoted = err?.message.split("pane output:\n")[1]?.split("; worktree responde-solo removed")[0] ?? "";
		expect(quoted.length).toBeLessThanOrEqual(SETUP_OUTPUT_TAIL_CHARS);
		expect(quoted.endsWith("__HERDR_SETUP_FAIL__\n❯")).toBe(true);
		expect(quoted.startsWith("línea ruidosa")).toBe(true);
		expect(quoted).not.toContain("línea ruidosa 0 ");
	});

	it("the setup failed and the branch is unmerged → the undo's `branch -d` refuses; the branch stays, said with git's reason, never a failure", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake, { unmerged: ["responde-solo"] });
		void scriptSetupInCreatedPane(fake, "FAIL", "__HERDR_SETUP_FAIL__");
		await expect(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true })).rejects.toThrow(/worktree responde-solo removed \(branch responde-solo kept: error: the branch 'responde-solo' is not fully merged\), workspace \S+ · responde-solo closed$/);
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String), force: true }]);
	});

	it("agent.start fails after a good setup → undone WITHOUT force (the agent may already have written to the checkout; a checkout the setup left dirty is refused and the error carries the by-hand commands), branch -d still runs", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi not found" });
		await expect(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true })).rejects.toThrow(/^herdr-tools: herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr agent\.start: agent_start_failed — pi not found; worktree responde-solo removed \(branch responde-solo deleted\), workspace \1 · responde-solo closed$/);
		expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: expect.any(String) }]);
		expect(r.git.calls.at(-1)).toEqual(["branch", "-d", "responde-solo"]);
	});

	it("the pane and the workspace are gone before the undo (the setup's pane vanishes; worktree.remove answers workspace_not_found) → treated as already closed: the checkout gone already, branch -d still runs, the record is closed, the error says so", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		// The pane vanishes while the setup runs (closed by hand, herdr cleaned it up) and the workspace with it.
		void scriptSetupInCreatedPane(fake, "never").then((paneId) => fake?.removePane(paneId));
		fake.failOnce("worktree.remove", { code: "workspace_not_found", message: "workspace w3 not found" });
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_run pane "\S+" — does not exist[\s\S]*; workspace \1 no longer existed and the checkout is gone already; branch responde-solo deleted, workspace \1 · responde-solo closed$/);
		expect(methods(fake)).not.toContain("agent.start");
		expect(r.git.calls.at(-1)).toEqual(["branch", "-d", "responde-solo"]);
		expect(r.launches.live()).toEqual([]);
	});

	// NUT-244: the rollback undoes a leftover checkout by its path as `herdr_close` does since NUT-243 — real git in a tmp repository.
	/** A real repository on `main` with one commit, git for the launch run for real, and the fake adding the checkout on disk at the convention path. */
	function realGitRig(server: FakeHerdr): WorktreeRig & { path: string } {
		const repo = mkdtempSync(join(tmpdir(), "herdr-launch-repo-"));
		tmpDirs.push(repo);
		const g = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "pipe" });
		g("init", "-q", "-b", "main");
		g("commit", "-q", "--allow-empty", "-m", "base");
		const path = worktreesPath(basename(repo), "responde-solo");
		tmpDirs.push(dirname(path));
		const clock = { t: 0 };
		const r = rig(server, {}, { git: { run: gitRunner }, setupTimeoutMs: 5_000, setupClock: { now: () => clock.t, sleep: async (ms) => void (clock.t += ms), pollMs: 250 } });
		return { ...r, git: fakeGit({}), repo, path };
	}
	const BRANCH = "refs/heads/responde-solo";
	/** Whether the checkout and the branch are still there, as git says. */
	const leftIn = (repo: string, path: string): { checkout: boolean; branch: boolean } => ({ checkout: existsSync(path), branch: execFileSync("git", ["for-each-ref", "--format=%(refname)", BRANCH], { cwd: repo, encoding: "utf8" }).trim() === BRANCH });

	it("the workspace is gone before the undo and the checkout is still mounted → removed by its path (unforced), the branch deleted, nothing left (NUT-244)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const r = realGitRig(fake);
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi not found" });
		fake.failOnce("worktree.remove", { code: "workspace_not_found", message: "workspace w2 not found" });
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "none", worktree: true }));
		expect(err?.message).toMatch(/^herdr-tools: herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr agent\.start: agent_start_failed — pi not found; workspace \1 no longer existed and the checkout was removed by its path; branch responde-solo deleted, workspace \1 · responde-solo closed$/);
		expect(leftIn(r.repo, r.path)).toEqual({ checkout: false, branch: false });
		expect(r.launches.live()).toEqual([]);
	});

	it("the workspace is gone before the undo and the checkout is dirty → kept with git's reason, the branch kept, the record stays, the remedy is the path form (NUT-244)", async () => {
		fake = await startFakeHerdr({ worktreesOnDisk: true });
		const r = realGitRig(fake);
		fake.after("worktree.create", () => void writeFileSync(join(r.path, "scratch.txt"), "work in progress\n"));
		fake.failOnce("agent.start", { code: "agent_start_failed", message: "pi not found" });
		fake.failOnce("worktree.remove", { code: "workspace_not_found", message: "workspace w2 not found" });
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "none", worktree: true }));
		const workspaceId = r.launches.live()[0]?.workspaceId;
		expect(workspaceId).toMatch(/^w\d+$/);
		expect(err?.message.replace(/^herdr-tools: /, "")).toMatch(new RegExp(`; workspace ${workspaceId} · responde-solo ALSO failed to close: workspace ${workspaceId} no longer exists and git refused the removal of the checkout by its path: [^]* — it is still this session's; by hand: git worktree remove --force ${r.path.replaceAll(".", "\\.")} and git branch -d responde-solo$`));
		expect(leftIn(r.repo, r.path)).toEqual({ checkout: true, branch: true });
	});

	it("the undo itself fails → the error names the by-hand commands (herdr_close only undoes a clean worktree whose branch is at its base, D7) and the record stays", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "FAIL", "__HERDR_SETUP_FAIL__");
		fake.failOnce("worktree.remove", { code: "internal_error", message: "git died" });
		const err = await rejection(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true }));
		const workspaceId = r.launches.live()[0]?.workspaceId;
		const text = err?.message.replace(/^herdr-tools: /, "") ?? "";
		expect(text).toMatch(/^herdr_launch rollback \(workspace (\S+) · responde-solo\) — herdr_launch setup "npm ci" — failed \(FAIL in pane \S+\); pane output:\n❯ npm ci && printf[\s\S]*__HERDR_SETUP_FAIL__\n❯; workspace w\d+ · responde-solo ALSO failed to close/);
		expect(text.endsWith(`; workspace ${workspaceId} · responde-solo ALSO failed to close: herdr worktree.remove: internal_error — git died — it is still this session's; by hand: herdr worktree remove --force --workspace ${workspaceId} (or git worktree remove --force ${worktreesPath(basename(r.repo), "responde-solo")} if that workspace no longer exists) and git branch -d responde-solo`)).toBe(true);
		expect(workspaceId).toMatch(/^w\d+$/);
		expect(r.git.calls.some((c) => c[0] === "branch")).toBe(false);
	});

	it("worktree.create fails → nothing remains (no worktree, no workspace, no record) and the error carries herdr's reason (AC5)", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		fake.failOnce("worktree.create", { code: "worktree_create_failed", message: "fatal: not a git repository" });
		await expect(r.run({ task: "responde solo OK", cwd: r.repo, worktree: true })).rejects.toThrow(/^herdr-tools: herdr worktree\.create: worktree_create_failed — fatal: not a git repository$/);
		// NUT-151: the snapshot after the failed creation looks for the repository's workspace (none here: the fake opened none).
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "worktree.create", "session.snapshot"]);
		expect(r.launches.live()).toEqual([]);
		expect((await r.client.snapshot()).workspaces.some((w) => w.label === "responde-solo")).toBe(false);
	});

	it("cwd outside a repo with worktree: true → validation error before any effect (AC6)", async () => {
		fake = await startFakeHerdr();
		const outside = worktreeRig(fake, { repoRoot: undefined });
		await expect(outside.run({ task: "x", cwd: "/tmp", worktree: true })).rejects.toThrow(/^herdr-tools: herdr_launch worktree — \/tmp is not inside a git repo \(worktree:true requires one\); remove the flag for a normal launch$/);
		expect(methods(fake)).toEqual([]);
	});

	it("cwd outside a repo without the key → a plain launch in a tab of this session's workspace, no worktree and no note (AC6, NUT-179)", async () => {
		fake = await startFakeHerdr();
		const outside = worktreeRig(fake, { repoRoot: undefined });
		const result = await outside.run({ task: "x", cwd: "/tmp" });
		expect(methods(fake).slice(0, 4)).toEqual(["ping", "session.snapshot", "tab.create", "agent.start"]);
		expect(result).not.toHaveProperty("note");
		expect(result.text).not.toContain("repo git");
		expect(outside.git.calls).toEqual([]);
	});

	it("an explicit setupCommand → that literal runs instead of the lockfile's", async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "npm ci --ignore-scripts", worktree: true });
		expect(result.setup).toBe("npm ci --ignore-scripts");
		expect(fake.requests.filter((q) => q.method === "pane.send_text").map((q) => q.params.text)).toEqual(["npm ci --ignore-scripts && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL"]);
	});

	it('setupCommand "none" → no setup at all, said', async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "none", worktree: true });
		expect(fake.requests.filter((q) => q.method === "pane.send_text")).toHaveLength(0);
		expect(methods(fake).slice(0, 5)).toEqual(["ping", "session.snapshot", "worktree.create", "session.snapshot", "agent.start"]);
		expect(result.setup).toBe("none");
		expect(result.text).toContain('No setup: "none" asked.');
	});

	it('setupCommand "auto" → the lockfile\'s command is detected, never the word "auto" typed into the shell', async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake);
		void scriptSetupInCreatedPane(fake, "OK");
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "auto", worktree: true });
		expect(fake.requests.filter((q) => q.method === "pane.send_text").map((q) => q.params.text)).toEqual(["npm ci && printf '__HERDR_SETUP_%s__\\n' OK || printf '__HERDR_SETUP_%s__\\n' FAIL"]);
		expect(result.setup).toBe("npm ci");
	});

	it('setupCommand "auto" without a known lockfile → no setup, and the result says why', async () => {
		fake = await startFakeHerdr();
		const r = worktreeRig(fake, {}, {}, { lockfile: false });
		const result = await r.run({ task: "responde solo OK", cwd: r.repo, setupCommand: "auto", worktree: true });
		expect(fake.requests.filter((q) => q.method === "pane.send_text")).toHaveLength(0);
		expect(result.setup).toBe("none");
		expect(result.text).toContain("No setup: no known lockfile.");
	});
});

describe("herdr_launch: timeout, close and label (#92)", () => {
	it("`timeout` lands on the record in ms, and the prompt stamps `promptedAt` — the watcher's clock starts there", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const before = Date.now();
		await r.run({ task: "responde solo OK", cwd: "/tmp", timeout: "2m" });
		expect(r.launches.live()[0]).toEqual(expect.objectContaining({ name: "responde-solo", prompted: true, timeoutMs: 120_000 }));
		expect(r.launches.live()[0]?.promptedAt).toBeGreaterThanOrEqual(before);
		expect(r.launches.live()[0]?.promptedAt).toBeLessThanOrEqual(Date.now());
	});

	it("`timeout` 0, junk or empty → refused before anything is created", async () => {
		fake = await startFakeHerdr();
		for (const bad of ["0", "later", " ", "1.5m"]) {
			await expect(rig(fake).run({ task: "x", cwd: "/tmp", timeout: bad })).rejects.toThrow(
				`herdr-tools: herdr_launch timeout — must be a duration: 30s, 45m or 2h (a lone integer is seconds); received "${bad}"`,
			);
		}
		expect(methods(fake).filter((m) => m === "workspace.create")).toHaveLength(0);
	});

	it("`close` is the record's, off unless asked", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "responde solo OK", cwd: "/tmp" });
		expect(r.launches.live()[0]?.close).toBeUndefined();
		await r.run({ task: "otro", cwd: "/tmp", close: true });
		expect(r.launches.live()[1]?.close).toBe(true);
	});

	it("a refused prompt leaves the record un-prompted and un-stamped: the watcher does not take it for working", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.after("agent.start", (req) => fake!.setStatus(String(req.params.pane_id), "blocked"));
		await r.run({ task: "responde solo OK", cwd: "/tmp" });
		expect(r.launches.live()[0]).toEqual(expect.objectContaining({ prompted: false }));
		expect(r.launches.live()[0]?.promptedAt).toBeUndefined();
	});

	it("`label` names what carries one — the tab of the default, or the workspace when asked; without it the agent's name does (as before)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ task: "responde solo OK", cwd: "/tmp", label: "revision 1" });
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toEqual({ cwd: "/tmp", label: "revision 1", workspace_id: "w1", focus: false });
		// NUT-235: the tab put this session's workspace in /tmp too — a workspace asks for a cwd no workspace holds; a tab on it is never refused.
		const other = mkdtempSync(join(tmpdir(), "herdr-launch-cwd-"));
		tmpDirs.push(other);
		await r.run({ task: "responde solo OK", cwd: other, label: "revision 2", topology: "workspace" });
		expect(fake.requests.find((q) => q.method === "workspace.create")?.params).toEqual({ cwd: other, label: "revision 2", focus: false });
		// Without a label the agent's name: the third launch takes -3 (the first two are live, whatever their labels).
		await r.run({ task: "responde solo OK", cwd: other });
		expect(fake.requests.filter((q) => q.method === "tab.create").map((q) => q.params.label)).toEqual(["revision 1", "responde-solo-3"]);
	});

	/** On real timers: waits for `cond`, failing with the evidence if `ms` passes first. */
	const waitFor = async (cond: () => boolean, evidence: () => string, ms = 3000): Promise<void> => {
		expect(await pollUntil(cond, ms), evidence()).toBe(true);
	};

	/** A watcher on the rig's launches, polling every 20 ms; its notices land in the array it returns. */
	const watching = (r: ReturnType<typeof rig>) => {
		const delivered: string[] = [];
		const watcher = createWatcher({ client: r.client, launches: r.launches, deliver: (text) => delivered.push(text), git: { run: gitRunner }, pollMs: 20 });
		watcher.start();
		return { delivered, stop: () => watcher.stop() };
	};

	it("end to end: a real launch, then the watcher tells SETTLED with the agent's lines", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const w = watching(r);
		try {
			const quick = await r.run({ task: "responde solo OK", cwd: "/tmp" });
			// The prompt went and the fake's agent is idle: a turn shorter than the poll is still a settle (v1's rule), with its lines.
			await waitFor(() => w.delivered.length >= 1, () => JSON.stringify(w.delivered));
			expect(w.delivered[0]).toMatch(new RegExp(`^SETTLED idle responde-solo ${quick.paneId}\\n`));
			expect(w.delivered[0]).toContain("OK");
		} finally {
			w.stop();
		}
	});

	it("end to end: TIMEOUT when the clock runs out — the launch is kept, nothing closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const w = watching(r);
		try {
			const slow = await r.run({ task: "tarda", cwd: "/tmp", name: "slow", timeout: "1s" });
			fake.setStatus(slow.paneId, "working");
			await waitFor(() => w.delivered.length >= 1, () => JSON.stringify(w.delivered));
			expect(w.delivered[0]).toMatch(new RegExp(`^TIMEOUT slow ${slow.paneId}\\n`));
			expect(r.launches.live().map((l) => l.name)).toEqual(["slow"]);
		} finally {
			w.stop();
		}
	});

	it("end to end: a timed-out agent that settles later is still told, once", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const w = watching(r);
		try {
			const slow = await r.run({ task: "tarda", cwd: "/tmp", name: "slow", timeout: "1s" });
			fake.setStatus(slow.paneId, "working");
			await waitFor(() => w.delivered.length >= 1, () => JSON.stringify(w.delivered));
			fake.setStatus(slow.paneId, "idle");
			await waitFor(() => w.delivered.length >= 2, () => JSON.stringify(w.delivered));
			expect(w.delivered[1]).toMatch(new RegExp(`^SETTLED idle slow ${slow.paneId}\\n`));
			await tick(60); // unconditional: it asserts that nothing more arrives, and «nothing» has no condition to wait on (3 polls of the 20 ms watcher)
			expect(w.delivered).toHaveLength(2);
		} finally {
			w.stop();
		}
	});
});

// ---- NUT-149: one workspace per feature — an agent joins the worktree of a live launch (probe: docs/probe-149.md)

describe("herdr_launch: one workspace per feature (NUT-149)", () => {
	/** A linked worktree this session launched and still holds: the owner's live record (workspace `w1`, the one the fake knows) and the git that answers for it. */
	function sharedRig(server: FakeHerdr) {
		const main = mkdtempSync(join(tmpdir(), "herdr-launch-main-"));
		tmpDirs.push(main);
		const linked = join(main, "linked");
		mkdirSync(linked);
		const r = worktreeRig(server, { repoRoot: main, linked, commonDir: join(main, ".git") }, {}, { lockfile: false });
		const owner = r.launches.add({ name: "owner", topology: "workspace", cwd: linked, branch: "owner", base: "main", mainCheckout: main, createdAt: 1 });
		r.launches.markCreated(owner, { paneId: "w1:p1", tabId: "w1:t2", workspaceId: "w1" });
		return { ...r, linked, owner };
	}
	const WHERE = "in owner's workspace w1 (its worktree, branch owner): a tab of that workspace, without its own worktree or setup";
	/** NUT-149: an owner as a real worktree launch leaves it — agent and branch both `key`, the record's cwd the convention path — for a launch from the MAIN checkout (`r.repo`, where git's toplevel is the main checkout). */
	function byNameRig(server: FakeHerdr, key: string, gitState: { branches?: string[] } = {}) {
		const r = worktreeRig(server, gitState, {}, { lockfile: false });
		const owner = r.launches.add({ name: key, topology: "workspace", cwd: worktreesPath(basename(r.repo), key), branch: key, base: "main", mainCheckout: r.repo, createdAt: 1 });
		r.launches.markCreated(owner, { paneId: "w1:p1", tabId: "w1:t2", workspaceId: "w1" });
		return { ...r, owner, key };
	}
	const JOINED = "a tab of that workspace, without its own worktree or setup";

	it("from the MAIN checkout, `name` equal to the branch of a LIVE owner → joins its worktree: one more tab in the owner's workspace, `sharedWith` + note; no worktree.create, no setup, git never asked (no `-2` on the branch); the owner's agent lives under that name, so the agent takes the next free one, said", async () => {
		fake = await startFakeHerdr();
		const r = byNameRig(fake, "nut-149", { branches: ["nut-149"] });
		const result = await r.run({ task: "x", name: "nut-149", cwd: r.repo, worktree: true });
		expect(methods(fake)).not.toContain("worktree.create");
		expect(methods(fake)).not.toContain("workspace.create");
		expect(methods(fake)).not.toContain("pane.send_text");
		expect(r.git.calls).toEqual([]);
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toEqual({ cwd: r.owner.cwd, label: "nut-149-2", workspace_id: "w1", focus: false });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ name: "nut-149-2", pane_id: result.paneId });
		const where = `in nut-149's workspace w1 (its worktree, branch nut-149): ${JOINED}`;
		expect(result).toMatchObject({ name: "nut-149-2", workspaceId: "w1", cwd: r.owner.cwd, note: `${where}; name nut-149-2: "nut-149" is already a live agent` });
		expect(result).not.toHaveProperty("branch");
		expect(result).not.toHaveProperty("setup");
		expect(r.launches.live().find((x) => x.name === "nut-149-2")).toMatchObject({ topology: "tab", targetId: result.tabId, workspaceId: "w1", sharedWith: "nut-149", status: "live" });
		expect(r.owner.status).toBe("live");
	});

	it("the task's slug equal to the branch of a live owner → the same join, no explicit name; the agent is <slug>-2 in that workspace, never a second worktree", async () => {
		fake = await startFakeHerdr();
		const task = "nut-149 review";
		const r = byNameRig(fake, slugify(task), { branches: [slugify(task)] });
		const result = await r.run({ task, cwd: r.repo, worktree: true });
		expect(result).toMatchObject({ name: "nut-149-review-2", workspaceId: "w1" });
		expect(methods(fake)).not.toContain("worktree.create");
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toMatchObject({ workspace_id: "w1" });
	});

	it("the `-2` refusal stays for a branch with no live owner (a dead worktree): `name` equal to an existing branch whose record is closed → refused as before, nothing created", async () => {
		fake = await startFakeHerdr();
		const r = byNameRig(fake, "nut-149", { branches: ["nut-149"] });
		r.launches.markClosed(r.owner);
		const err = await rejection(r.run({ task: "x", name: "nut-149", cwd: r.repo, worktree: true }));
		expect(err?.message).toBe('herdr-tools: herdr_launch name "nut-149" — a branch or a worktree directory with that name already exists; try "nut-149-2"');
		expect(fake.requests.map((q) => q.method)).not.toContain("worktree.create");
		expect(fake.requests.map((q) => q.method)).not.toContain("tab.create");
	});

	it("worktree: false never joins: `name` equal to a live owner's branch is an explicit normal launch — the ordinary naming applies (here the live agent's name), no tab in the owner's workspace", async () => {
		fake = await startFakeHerdr();
		const r = byNameRig(fake, "nut-149");
		const err = await rejection(r.run({ task: "x", name: "nut-149", cwd: r.repo, worktree: false }));
		expect(err?.message).toBe('herdr-tools: herdr_launch name "nut-149" — a live agent with that name already exists; try "nut-149-2"');
		expect(fake.requests.map((q) => q.method)).not.toContain("workspace.create");
		expect(fake.requests.map((q) => q.method)).not.toContain("tab.create");
	});

	it("cwd inside the linked worktree of a live launch → creates a tab in the owner's workspace and nothing else: tab.create with the checkout as cwd, agent.start in its pane; no worktree.create, no workspace.create, no setup", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		expect(methods(fake)).not.toContain("worktree.create");
		expect(methods(fake)).not.toContain("workspace.create");
		expect(methods(fake)).not.toContain("pane.send_text");
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toEqual({ cwd: r.linked, label: "x", workspace_id: "w1", focus: false });
		expect(fake.requests.find((q) => q.method === "agent.start")?.params).toMatchObject({ name: "x", pane_id: result.paneId });
	});

	it("…and the result and the record say where it went: a tab of the owner's workspace, the checkout as cwd, `sharedWith` and the note; no branch, no setup", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		expect(result).toMatchObject({ name: "x", workspaceId: "w1", tabId: result.tabId, paneId: result.paneId, cwd: r.linked, blocked: false, note: WHERE });
		expect(result).not.toHaveProperty("branch");
		expect(result).not.toHaveProperty("setup");
		expect(result.text).toContain(`(tab ${result.tabId} in workspace w1 · cwd ${r.linked}). ${WHERE}.`);
		const rec = r.launches.live().find((x) => x.name === "x");
		expect(rec).toMatchObject({ topology: "tab", targetId: result.tabId, workspaceId: "w1", cwd: r.linked, sharedWith: "owner", note: WHERE, status: "live" });
		expect(rec).not.toHaveProperty("branch");
	});

	it("`topology` with a shared worktree → ignored, said after where it went", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, topology: "workspace", worktree: true });
		expect(result.note).toBe(`${WHERE}; topology is ignored: the agent lives in a tab of the shared worktree's workspace`);
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toMatchObject({ workspace_id: "w1" });
		expect(methods(fake)).not.toContain("worktree.create");
		expect(methods(fake)).not.toContain("workspace.create");
	});

	it("`setupCommand` with a shared worktree → ignored, said after where it went: the shared worktree already has its setup", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, setupCommand: "npm ci", worktree: true });
		expect(result.note).toBe(`${WHERE}; setupCommand is ignored: the shared worktree already has its setup`);
		expect(methods(fake)).not.toContain("pane.send_text");
		expect(result).not.toHaveProperty("setup");
	});

	it("`label` with a shared worktree → names the tab (the default is the agent's name)", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, label: "review", worktree: true });
		expect(result.note).toBe(WHERE);
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toMatchObject({ label: "review", workspace_id: "w1" });
	});

	it("herdr_close of the joined agent closes its tab only — the worktree, its workspace and the owner stay (no worktree.remove)", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		const result = await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		expect(await r.close({ targets: ["x"] })).toBe(`x closed (tab ${result.tabId})`);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(methods(fake)).not.toContain("workspace.close");
		expect(r.owner.status).toBe("live");
	});

	it("herdr_close of the owner while the joined agent is live → NO: the shared worktree is never removed (herdr would take the agent down with the workspace); the record stays live", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		expect(await r.close({ targets: ["owner"] })).toBe(
			"owner NOT closed — worktree shared with x (living in its workspace w1 · owner) and herdr would take it with the worktree; close it first (herdr_close x); the worktree and its workspace stay there and are still this session's",
		);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(r.owner.status).toBe("live");
	});

	it("herdr_close of the owner while TWO joined agents are live → the same refusal in the plural: both are named, «take them … close them first»", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		await r.run({ task: "y", name: "y", cwd: r.linked, worktree: true });
		expect(await r.close({ targets: ["owner"] })).toBe(
			"owner NOT closed — worktree shared with x, y (living in its workspace w1 · owner) and herdr would take them with the worktree; close them first (herdr_close x, y); the worktree and its workspace stay there and are still this session's",
		);
		expect(methods(fake)).not.toContain("worktree.remove");
		expect(r.owner.status).toBe("live");
	});

	it("the owner is matched through a symlinked path too: the record's cwd is the convention path as written (under a symlinked HOME) and git's toplevel is the realpath → joined, not the linked_worktree_source refusal", async () => {
		fake = await startFakeHerdr();
		const main = mkdtempSync(join(tmpdir(), "herdr-launch-main-"));
		tmpDirs.push(main);
		const real = join(main, "real");
		mkdirSync(real);
		const linked = join(main, "linked");
		symlinkSync(real, linked, "dir");
		// Git answers the realpath; the record was written with the symlinked one.
		const r = worktreeRig(fake, { repoRoot: main, linked: real, commonDir: join(main, ".git") }, {}, { lockfile: false });
		const owner = r.launches.add({ name: "owner", topology: "workspace", cwd: linked, branch: "owner", base: "main", mainCheckout: main, createdAt: 1 });
		r.launches.markCreated(owner, { paneId: "w1:p1", tabId: "w1:t2", workspaceId: "w1" });
		const result = await r.run({ task: "x", name: "x", cwd: real, worktree: true });
		expect(fake.requests.find((q) => q.method === "tab.create")?.params).toMatchObject({ workspace_id: "w1" });
		expect(result).toMatchObject({ name: "x", workspaceId: "w1" });
		expect(methods(fake)).not.toContain("worktree.create");
	});

	it("once the joined agent is closed, the owner's close is no longer held by the shared-worktree guard", async () => {
		fake = await startFakeHerdr();
		const r = sharedRig(fake);
		await r.run({ task: "x", name: "x", cwd: r.linked, worktree: true });
		await r.close({ targets: ["x"] });
		const line = await r.close({ targets: ["owner"] });
		expect(line).not.toContain("worktree shared");
	});
});

// ---- NUT-234: where an agent opens — the workspace is decided by who owns the code; the tab by the launcher
// The rig of the placement tests: a checkout (main or linked), a builder's workspace in a snapshot, a fake serving it, a git that says which.

/** A checkout: a real directory (the launch's `cwd` must exist). */
const checkout = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-launch-checkout-"));
	tmpDirs.push(dir);
	return dir;
};
/** The sample snapshot plus a workspace `ws` of one tab whose panes, in this order, carry the named agents working in `cwd`. */
const builders = (ws: string, cwd: string, panes: { paneId: string; name: string | null }[], agentsReversed = false): SessionSnapshot => {
	const tabId = `${ws}:t1`;
	const paneOf = ({ paneId, name }: { paneId: string; name: string | null }): PaneInfo => ({ pane_id: paneId, terminal_id: `term_${paneId}`, workspace_id: ws, tab_id: tabId, focused: false, cwd, agent: name === null ? null : "pi", agent_status: name === null ? "unknown" : "working", revision: 3 });
	const agentOf = ({ paneId, name }: { paneId: string; name: string | null }): AgentInfo | undefined => (name === null ? undefined : { ...paneOf({ paneId, name }), name, interactive_ready: true, state_change_seq: 12 });
	const newPanes = panes.map(paneOf);
	const newAgents = panes.map(agentOf).filter((a): a is AgentInfo => a !== undefined);
	const sample = sampleSnapshot();
	return {
		...sample,
		workspaces: [...sample.workspaces, { workspace_id: ws, number: 9, label: `${ws}-label`, focused: false, pane_count: newPanes.length, tab_count: 1, active_tab_id: tabId, agent_status: "working" }],
		tabs: [...sample.tabs, { tab_id: tabId, workspace_id: ws, number: 1, label: "nut-177", focused: false, pane_count: newPanes.length, agent_status: "working" }],
		panes: [...sample.panes, ...newPanes],
		agents: [...sample.agents, ...(agentsReversed ? newAgents.reverse() : newAgents)],
	};
};
/** A fake serving the given snapshot: assigned to `fake` by the test (so it is narrowed there, as everywhere in this file). */
const rigged = async (snapshot: SessionSnapshot): Promise<FakeHerdr> => {
	const server = await startFakeHerdr();
	server.setSnapshot(snapshot);
	return server;
};
/** A git that says `dir` is the MAIN checkout of a repository (`mainCheckout`), or a LINKED worktree of one (`linked`). */
const checkoutGit = (which: { mainCheckout: string } | { linked: string }): ReturnType<typeof fakeGit> => ("mainCheckout" in which ? fakeGit({ repoRoot: which.mainCheckout }) : fakeGit({ repoRoot: "/repo/main", linked: which.linked }));

/** The three creation calls the fake got, in order, with their params. */
const creations = (server: FakeHerdr): [string, unknown][] => server.requests.filter((q) => /^(tab|pane|workspace)\.(create|split)$/.test(q.method)).map((q) => [q.method, q.params]);

describe("herdr_launch: where an agent opens (NUT-234)", () => {
	it("a MAIN checkout where a live agent works in ANOTHER workspace → a tab of the LAUNCHER's workspace, never beside, never a new workspace", async () => {
		const dir = checkout();
		// The builder's cwd as herdr reports it carries a trailing slash: normalized on both sides.
		fake = await rigged(builders("w9X", `${dir}/`, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const git = checkoutGit({ mainCheckout: dir });
		const r = rig(fake, {}, { git });
		const result = await r.run({ task: "review NUT-177", name: "review", cwd: dir, worktree: false });
		expect(creations(fake)).toEqual([["tab.create", { cwd: dir, label: "review", workspace_id: "w1", focus: false }]]);
		expect(result).toMatchObject({ name: "review", workspaceId: "w1", cwd: dir, blocked: false });
		expect(result).not.toHaveProperty("inWorkspaceOf");
		expect(result.text.startsWith(`Launched review in ${result.paneId} (tab ${result.tabId} in workspace w1 (the launcher's) · cwd ${dir}). `)).toBe(true);
		expect(r.launches.live()[0]).toMatchObject({ topology: "tab", targetId: result.tabId });
		// Git is asked which checkout it is, only once a live agent is seen in that cwd.
		expect(git.calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["rev-parse --show-toplevel", "rev-parse --path-format=absolute"]);
	});

	it("the same agent in the LAUNCHER's own workspace → a tab, not a split", async () => {
		const dir = checkout();
		fake = await rigged(builders("w9X", "/elsewhere", [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake, {}, { git: checkoutGit({ mainCheckout: dir }) });
		// A second agent, beta, lives in this session's own workspace (w1:p2) and works in the launch's cwd.
		const snapshot = await r.client.snapshot();
		fake.setSnapshot({ ...snapshot, agents: [...snapshot.agents, { ...snapshot.agents[0]!, name: "beta", pane_id: "w1:p2", cwd: dir }], panes: snapshot.panes.map((p) => (p.pane_id === "w1:p2" ? { ...p, cwd: dir, agent: "pi", agent_status: "working" } : p)) });
		const result = await r.run({ task: "review NUT-177", name: "review", cwd: dir, worktree: false });
		expect(creations(fake)).toEqual([["tab.create", { cwd: dir, label: "review", workspace_id: "w1", focus: false }]]);
		expect(result.tabId).not.toBe("w1:t1");
		expect(result.text).toContain(`(tab ${result.tabId} in workspace w1 (the launcher's) · cwd ${dir})`);
	});

	it("a LINKED worktree with its builder → a tab of the BUILDER's workspace, whoever launched the builder; the result says whose workspace and names it", async () => {
		const dir = checkout();
		fake = await rigged(builders("w9X", dir, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake, {}, { git: checkoutGit({ linked: dir }) });
		const result = await r.run({ task: "review NUT-177", name: "review", cwd: dir, worktree: false });
		expect(creations(fake)).toEqual([["tab.create", { cwd: dir, label: "review", workspace_id: "w9X", focus: false }]]);
		expect(result).toMatchObject({ name: "review", workspaceId: "w9X", tabId: "w9X:t2", cwd: dir, inWorkspaceOf: { name: "nut-177", paneId: "w9X:p1" } });
		expect(result.text.startsWith(`Launched review in ${result.paneId} (tab w9X:t2 in workspace w9X (the builder's) · cwd ${dir}). `)).toBe(true);
		expect(result.text).not.toMatch(/beside|yours/);
		// The record is a tab's: herdr_close closes that tab alone and the builder stays.
		expect(r.launches.live()[0]).toMatchObject({ topology: "tab", targetId: "w9X:t2" });
		expect(await r.close({ targets: ["review"] })).toBe("review closed (tab w9X:t2)");
		expect((await r.client.snapshot()).agents.some((a) => a.name === "nut-177")).toBe(true);
	});

	it("the builder's tab already holds three panes → still a tab of its workspace: no cap left, no split ever without topology pane", async () => {
		const dir = checkout();
		fake = await rigged(
			builders("w9X", dir, [
				{ paneId: "w9X:p1", name: "nut-177" },
				{ paneId: "w9X:p2", name: "rev-1" },
				{ paneId: "w9X:p3", name: "rev-2" },
			],
			// herdr lists the agents in another order than the panes: the owner is still the first in PANE order.
			true,
		),
		);
		const r = rig(fake, {}, { git: checkoutGit({ linked: dir }) });
		const result = await r.run({ task: "review NUT-177", name: "rev-3", cwd: dir, worktree: false });
		expect(creations(fake)).toEqual([["tab.create", { cwd: dir, label: "rev-3", workspace_id: "w9X", focus: false }]]);
		expect(result.inWorkspaceOf).toEqual({ name: "nut-177", paneId: "w9X:p1" });
	});

	it("a linked worktree with NO live agent in it → a tab of the launcher's workspace (nothing says whose code it is)", async () => {
		const dir = checkout();
		fake = await rigged(builders("w9X", "/elsewhere", [{ paneId: "w9X:p1", name: "nut-177" }]));
		const git = checkoutGit({ linked: dir });
		const r = rig(fake, {}, { git });
		const result = await r.run({ task: "t", name: "s", cwd: dir, worktree: false });
		expect(result.workspaceId).toBe("w1");
		expect(git.calls).toEqual([]);
	});

	it("an explicit topology tab wins over the builder's worktree → a tab of THIS session's workspace, no split, nothing said about the builder", async () => {
		const dir = checkout();
		fake = await rigged(builders("w9X", dir, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake, {}, { git: checkoutGit({ linked: dir }) });
		const result = await r.run({ task: "review NUT-177", name: "review", cwd: dir, worktree: false, topology: "tab" });
		expect(creations(fake)).toEqual([["tab.create", { cwd: dir, label: "review", workspace_id: "w1", focus: false }]]);
		expect(result).toMatchObject({ workspaceId: "w1" });
		expect(result).not.toHaveProperty("inWorkspaceOf");
		expect(result.text).toContain(`(tab ${result.tabId} in workspace w1 · cwd ${dir})`);
		expect(result.text).not.toMatch(/builder's|launcher's|beside/);
	});

	it("topology pane, asked by hand → a split of the LAUNCHER's own pane, whatever lives in the cwd; topology workspace → a workspace of its own", async () => {
		const dir = checkout();
		fake = await rigged(builders("w9X", dir, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake, {}, { git: checkoutGit({ linked: dir }) });
		const split = await r.run({ task: "review NUT-177", name: "rev-pane", cwd: dir, worktree: false, topology: "pane" });
		expect(creations(fake)).toEqual([["pane.split", { direction: "right", cwd: dir, target_pane_id: "w1:p1", focus: false, ratio: 0.45 }]]);
		expect(split).toMatchObject({ workspaceId: "w1", tabId: "w1:t1" });
		expect(split).not.toHaveProperty("inWorkspaceOf");
		expect(split.text).toContain(`(pane ${split.paneId} beside yours · cwd ${dir})`);
		// NUT-235: a workspace of its own needs a cwd no workspace holds — never the builder's folder, which would be refused.
		const free = checkout();
		const workspace = await r.run({ task: "review NUT-177", name: "rev-ws", cwd: free, worktree: false, topology: "workspace" });
		expect(creations(fake)[1]).toEqual(["workspace.create", { cwd: free, label: "rev-ws", focus: false }]);
		expect(workspace.workspaceId).not.toBe("w9X");
		expect(workspace.text).toContain(`(workspace ${workspace.workspaceId} "rev-ws" · tab ${workspace.tabId} · cwd ${free})`);
	});
});

// ---- NUT-235: a folder holds one workspace — the second topology:workspace launch on that cwd is refused
describe("herdr_launch: one workspace per folder (NUT-235)", () => {
	it("topology workspace on a cwd a live workspace already sits in → refused, nothing created, the error names the workspace and its label", async () => {
		const dir = checkout();
		// The live workspace's pane cwd as herdr reports it carries a trailing slash: normalized on both sides.
		fake = await rigged(builders("w9X", `${dir}/`, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake);
		await expect(r.run({ task: "second orchestrator", name: "orch-2", cwd: dir, topology: "workspace", worktree: false })).rejects.toThrow(
			`herdr-tools: workspace for ${dir} already exists: w9X "w9X-label" — launch a tab there (no topology) or close it first`,
		);
		expect(creations(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("through a symlink: the workspace sits in the real folder, the launch asks for a link to it → refused (the paths compared by their realpath)", async () => {
		const dir = checkout();
		const linked = join(tmpdir(), `herdr-launch-link-${process.pid}`);
		tmpDirs.push(linked);
		symlinkSync(dir, linked, "dir");
		fake = await rigged(builders("w9X", dir, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake);
		await expect(r.run({ task: "third orchestrator", name: "orch-3", cwd: linked, topology: "workspace", worktree: false })).rejects.toThrow(
			`herdr-tools: workspace for ${linked} already exists: w9X "w9X-label" — launch a tab there (no topology) or close it first`,
		);
		expect(creations(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
	});

	it("topology workspace on a DIFFERENT cwd → created; topology tab on the taken cwd → never refused", async () => {
		const taken = checkout();
		const other = checkout();
		fake = await rigged(builders("w9X", taken, [{ paneId: "w9X:p1", name: "nut-177" }]));
		const r = rig(fake);
		const fresh = await r.run({ task: "orchestrator elsewhere", name: "orch", cwd: other, topology: "workspace", worktree: false });
		expect(fresh.workspaceId).not.toBe("w9X");
		const tab = await r.run({ task: "review", name: "review", cwd: taken, topology: "tab", worktree: false });
		expect(tab.workspaceId).toBe("w1");
		expect(creations(fake).map(([method]) => method)).toEqual(["workspace.create", "tab.create"]);
	});
});

