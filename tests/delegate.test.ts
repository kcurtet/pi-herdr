import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { delegate, type DelegateEntry, MAX_TASK_BYTES, type MonitorSeam } from "../src/intents/delegate.ts";
import { launch, type LaunchEnv } from "../src/intents/launch.ts";
import type { Git } from "../src/intents/worktree.ts";
import { LaunchRegistry } from "../src/lifecycle/launches.ts";
import { DispatchRegistry } from "../src/lifecycle/registry.ts";
import { shellQuote } from "../src/jobs/settle.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";
import { GONE, MONITOR_INSTALL, MONITOR_MAX_TTL_MS } from "../src/jobs/protocol.ts";

let fake: FakeHerdr | undefined;
const tmpDirs: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "x", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" };
/** No repo anywhere (`/tmp` → a normal launch, #59): the launch only asks for the toplevel. */
const NO_REPO: Git = { run: async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" }) };

interface Rig {
	launches: LaunchRegistry;
	selfDir: string;
	/** The fake pi-monitor: every `ctx.executeTool("monitor", …)` lands here, in order. */
	jobs: Array<{ description: string; command: string; persistent: boolean; ttl_ms: number }>;
	refuseNext(reason: string): void;
	run(args: Record<string, unknown> & { tasks: Record<string, unknown>[] }, seam?: Partial<MonitorSeam>): ReturnType<typeof delegate>;
}

function rig(server: FakeHerdr, opts: Partial<Pick<LaunchEnv, "paneReadyWaitMs" | "readyWaitMs" | "promptWaitMs" | "paneReadyRetryMs" | "readyPollMs" | "promptRetryMs" | "git">> = {}): Rig {
	const herdrEnv = { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath };
	const base = mkdtempSync(join(tmpdir(), "herdr-delegate-"));
	tmpDirs.push(base);
	const client = createClient({ env: herdrEnv });
	const launches = new LaunchRegistry();
	const registry = new DispatchRegistry();
	const jobs: Rig["jobs"] = [];
	let refusal: string | undefined;
	const env: LaunchEnv = { env: herdrEnv, cwd: "/tmp", launches, registry, agentDir: join(base, "agent"), selfExtension: join(base, "self", "index.ts"), git: NO_REPO, ...opts };
	const seam: MonitorSeam = {
		hasMonitor: true,
		async startJob(args) {
			if (refusal) {
				const reason = refusal;
				refusal = undefined;
				return { isError: true, text: `Validation failed for tool "monitor": ${reason}` };
			}
			jobs.push(args);
			return { isError: false, taskId: `mon-${jobs.length}`, text: `Started mon-${jobs.length}` };
		},
	};
	return {
		launches,
		selfDir: env.selfExtension,
		jobs,
		refuseNext: (reason) => {
			refusal = reason;
		},
		run: (args, overrides) => delegate({ client, args, env, seam: { ...seam, ...overrides } }),
	};
}

const methods = (server: FakeHerdr): string[] => server.requests.map((r) => r.method);
function withSelfExtension(r: Rig): void {
	mkdirSync(dirname(r.selfDir), { recursive: true });
	writeFileSync(r.selfDir, "// extension\n");
}

/** A fake `herdr` binary for the job's shell (the socket fake above serves the launch; this one serves the script). */
function fakeHerdrBin(readLines: string[]): { dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "delegate-bin-"));
	tmpDirs.push(dir);
	const bin = join(dir, "herdr");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			'case "$1 $2" in',
			'  "agent get") echo \'{"result":{"agent":{"agent_status":"working"}}}\'; exit 0;;',
			'  "agent prompt") echo \'{"id":"cli:agent:prompt","result":{"agent":{"agent_status":"done","completion_seq":264}}}\'; exit 0;;',
			`  "agent read") printf '%s\\n' ${readLines.map((l) => `'${l}'`).join(" ")}; exit 0;;`,
			'  "tab close") echo "tab.close $3" >> "$FAKE_LOG"; exit 0;;',
			'esac',
			'exit 9',
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	return { dir };
}

describe("herdr_delegate: one item", () => {
	it("launches WITHOUT prompting, starts the settle job (the trailer inside the command), returns identity + taskId", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		withSelfExtension(r);
		const result = await r.run({ tasks: [{ task: "say READY-1 and stop" }] });
		expect(result.entries).toEqual([{ index: 0, name: "say-ready-stop", paneId: expect.any(String), tabId: expect.any(String), workspaceId: expect.any(String), cwd: "/tmp", taskId: "mon-1" }]);
		const e = result.entries[0]!;
		expect(e.paneId).toMatch(/^w\d+:p\d+$/);
		// The tool never prompts: the job is the single submission (D3).
		expect(methods(fake)).toEqual(["ping", "session.snapshot", "workspace.create", "agent.start", "agent.get"]);
		expect(r.jobs).toHaveLength(1);
		expect(r.jobs[0]).toEqual({ description: `herdr_delegate ${e.name} (/tmp)`, command: expect.any(String), persistent: true, ttl_ms: MONITOR_MAX_TTL_MS });
		// The command carries the task and the mailbox trailer (the fake names this session's agent `alpha`), quoted for the shell.
		expect(r.jobs[0]!.command).toContain(`text=$(printf '%b' 'say READY-1 and stop\\n\\n---\\n[herdr] Orquestador: alpha — to ask, herdr_ask({ to: "alpha" }); to report without blocking, herdr_send({ to: "alpha" }). Answer briefly, only the answer.')`);
		expect(r.jobs[0]!.command).toContain(`agent prompt "$name" "$text" --wait --until idle --until done --until blocked >"$out" 2>&1 &`);
		expect(r.jobs[0]!.command).toContain(`name=${e.name}`);
		expect(r.jobs[0]!.command).toContain(`pane=${e.paneId}`);
		expect(r.jobs[0]!.command).toContain(`tab=${e.tabId}`);
		expect(r.jobs[0]!.command).not.toContain("\n[herdr]");
		expect(r.jobs[0]!.command).toContain(`line='${GONE} ${e.name} ${e.paneId} ${e.tabId}'`);
		expect(r.launches.live().map((l) => l.name)).toEqual([e.name]);
		expect(result.text).toContain(`${e.name} (${e.paneId} · tab ${e.tabId}) job mon-1`);
		expect(result.text).toContain("mon-1");
	});

	it("the job's own run against the fake herdr binary: SETTLED done …, the agent's lines, CLOSED <tabId>", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ tasks: [{ task: "say READY-1 and stop" }] });
		const e = r.jobs[0]!;
		const tabId = /echo 'CLOSED ([^'\s]+)'/.exec(e.command)?.[1];
		const bin = fakeHerdrBin([" todo listo", " 186 passed", ` ${"x".repeat(700)}`, " line 4"]);
		const out = spawnSync("/bin/sh", ["-c", e.command], { encoding: "utf8", env: { PATH: `${bin.dir}:${process.env.PATH ?? ""}`, FAKE_LOG: join(bin.dir, "log") } });
		expect(out.status).toBe(0);
		const lines = out.stdout.split("\n").filter(Boolean);
		expect(lines).toHaveLength(6);
		expect(lines[0]).toMatch(/^SETTLED done say-ready-stop \S+ \S+ 264$/);
		expect(lines.slice(1)).toEqual([" todo listo", " 186 passed", ` ${"x".repeat(499)}`, " line 4", `CLOSED ${tabId ?? ""}`]);
		expect(readFileSync(join(bin.dir, "log"), "utf8").trim()).toBe(`tab.close ${tabId}`);
	});
});

describe("herdr_delegate: a batch, one item at a time, each on its own", () => {
	it("three items, the second fails to open → 1 and 3 run with jobs, three entries in order, the second an error naming the step, nothing of it remains", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.failOnce("workspace.create", { code: "workspace_create_failed", message: "cwd ilegible" });
		const result = await r.run({
			cwd: "/tmp",
			tasks: [{ task: "one", topology: "tab" }, { task: "two" }, { task: "three", topology: "tab" }],
		});
		expect(result.entries.map((e) => e.index)).toEqual([0, 1, 2]);
		expect(result.entries[0]).toMatchObject({ name: "one", taskId: "mon-1" });
		expect(result.entries[1]).toEqual({ index: 1, error: expect.stringMatching(/^herdr workspace\.create: workspace_create_failed — cwd ilegible$/) });
		expect(result.entries[2]).toMatchObject({ name: "three", taskId: "mon-2" });
		expect(r.launches.live().map((l) => l.name)).toEqual(["one", "three"]);
		expect(fake.requests.filter((q) => q.method === "workspace.create")).toHaveLength(1);
	});

	it("strictly in order: the second launch begins after the first job started", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ tasks: [{ task: "one" }, { task: "two" }] });
		const names = fake.requests.filter((q) => q.method === "agent.start").map((q) => q.params?.name);
		expect(names).toEqual(["one", "two"]);
		expect(r.jobs.map((j) => j.description)).toEqual(["herdr_delegate one (/tmp)", "herdr_delegate two (/tmp)"]);
	});

	it("top-level params are the defaults of every item; an item overrides what it wants", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ cwd: "/tmp", tier: "fast", tasks: [{ task: "one" }, { task: "two", name: "second", tier: "frontier" }] });
		const starts = fake.requests.filter((q) => q.method === "agent.start").map((q) => (q.params ?? {}) as { name?: string; args?: string[] });
		expect(starts.map((p) => p.name)).toEqual(["one", "second"]);
		expect(starts[0]?.args?.join(" ")).toMatch(/thinking[= ]low/);
		expect(starts[1]?.args?.join(" ")).toMatch(/thinking[= ]high/);
		expect(fake.requests.filter((q) => q.method === "workspace.create").every((q) => q.params?.cwd === "/tmp")).toBe(true);
	});

	it("two identical tasks get -2 on the second; an item without task or taskRef is an error entry and the others run", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "same" }, { task: "same" }, { name: "no-task" }] });
		expect(result.entries.map((e) => e.name ?? e.error)).toEqual(["same", "same-2", expect.stringMatching(/^herdr_delegate tasks\[2\] — hace falta `task` o `taskRef`$/)]);
		expect(r.jobs).toHaveLength(2);
	});

	it("empty tasks → validation error, nothing reaches herdr", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await expect(r.run({ tasks: [] })).rejects.toThrow(/^herdr-tools: herdr_delegate tasks — al menos un item$/);
		expect(methods(fake)).toEqual([]);
	});
});

describe("herdr_delegate: pi-monitor", () => {
	it("absent → every entry says so with the install line and the recipe; nothing is launched, nothing remains", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "one" }, { task: "two" }] }, { hasMonitor: false });
		expect(result.entries).toHaveLength(2);
		for (const e of result.entries) {
			expect(e.error).toContain(MONITOR_INSTALL);
			expect(e.error).toContain("README");
			expect(e.error).toContain("herdr agent wait");
		}
		expect(methods(fake)).toEqual([]);
		expect(r.launches.live()).toEqual([]);
		expect(r.jobs).toEqual([]);
	});

	it("the job refuses to start → the item is rolled back like a failed launch, the entry says why, the next item still runs", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		r.refuseNext("description: missing");
		const result = await r.run({ tasks: [{ task: "one" }, { task: "two" }] });
		expect(result.entries[0]).toEqual({ index: 0, error: expect.stringMatching(/^herdr_delegate rollback \(workspace \S+ · one\) — herdr_delegate tasks\[0\] — el job de asentamiento no arrancó: Validation failed for tool "monitor": description: missing; workspace \S+ · one cerrado$/) });
		expect(result.entries[1]).toMatchObject({ index: 1, name: "two", taskId: "mon-1" });
		expect(fake.requests.filter((q) => q.method === "workspace.close")).toHaveLength(1);
		expect(r.launches.live().map((l) => l.name)).toEqual(["two"]);
	});

	it("the job answers without taskId → rolled back the same way, and the entry does not end on a hanging dash", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "one" }] }, { startJob: async () => ({ isError: false, text: "", taskId: undefined }) });
		expect(result.entries[0]).toEqual({
			index: 0,
			error: expect.stringMatching(/^herdr_delegate rollback \(workspace \S+ · one\) — herdr_delegate tasks\[0\] — el job de asentamiento no arrancó: pi-monitor no devolvió taskId; workspace \S+ · one cerrado$/),
		});
		expect(r.launches.live()).toEqual([]);
		expect(methods(fake).filter((m) => m === "workspace.close")).toHaveLength(1);
	});

	it("the job answers isError without text → the reason is that, not a missing taskId", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "one" }] }, { startJob: async () => ({ isError: true, text: "  ", taskId: undefined }) });
		expect(result.entries[0]).toEqual({
			index: 0,
			error: expect.stringMatching(/^herdr_delegate rollback \(workspace \S+ · one\) — herdr_delegate tasks\[0\] — el job de asentamiento no arrancó: pi-monitor devolvió isError sin texto; workspace \S+ · one cerrado$/),
		});
		expect(r.launches.live()).toEqual([]);
	});
});

describe("herdr_delegate: what an item may carry", () => {
	const tooBig = /^herdr_delegate tasks\[0\] — demasiado grande: \d+ KiB \(codificado para el comando del job\), el máximo es 100 KiB — /;

	it("a task over MAX_TASK_BYTES is an error entry before anything is created (it travels inside the job's command: E2BIG otherwise)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "x".repeat(MAX_TASK_BYTES + 1) }, { task: "two" }] });
		expect(result.entries[0]?.error).toMatch(tooBig);
		expect(result.entries[0]?.error).toContain("101 KiB");
		expect(result.entries[1]).toMatchObject({ index: 1, name: "two", taskId: "mon-1" });
		expect(fake.requests.filter((q) => q.method === "agent.start").map((q) => q.params?.name)).toEqual(["two"]);
	});

	it("the cap is on the ENCODED text: a raw task under it whose encoding (every backslash doubled) exceeds it is refused the same way", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const task = "\\n".repeat(40 * 1024); // 80 KiB raw; 122,882 bytes once encoded for printf '%b' (every backslash doubled, plus the two quotes) → 121 KiB
		expect(Buffer.byteLength(task)).toBeLessThan(MAX_TASK_BYTES);
		const result = await r.run({ tasks: [{ task }, { task: "two" }] });
		expect(result.entries[0]?.error).toMatch(tooBig);
		expect(result.entries[0]?.error).toContain("121 KiB");
		expect(fake.requests.filter((q) => q.method === "agent.start").map((q) => q.params?.name)).toEqual(["two"]);
		expect(r.jobs).toHaveLength(1);
	});

	it("a taskRef over the cap is an error entry too (its content travels the same way): nothing launched, no job", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const dir = mkdtempSync(join(tmpdir(), "herdr-delegate-ref-"));
		tmpDirs.push(dir);
		const taskRef = join(dir, "brief.md");
		writeFileSync(taskRef, "y".repeat(MAX_TASK_BYTES + 1));
		const result = await r.run({ tasks: [{ taskRef }, { task: "two" }] });
		expect(result.entries[0]?.error).toMatch(tooBig);
		expect(result.entries[1]).toMatchObject({ index: 1, name: "two", taskId: "mon-1" });
		expect(fake.requests.filter((q) => q.method === "agent.start").map((q) => q.params?.name)).toEqual(["two"]);
		expect(r.launches.live().map((l) => l.name)).toEqual(["two"]);
	});

	it("an unknown top-level prop is nobody's default: a top-level task never becomes an item's task", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ task: "leaked", tasks: [{ name: "no-task" }, { task: "own" }] });
		expect(result.entries.map((e) => e.name ?? e.error)).toEqual([expect.stringMatching(/^herdr_delegate tasks\[0\] — hace falta `task` o `taskRef`$/), "own"]);
		expect(r.jobs).toHaveLength(1);
		expect(r.jobs[0]!.command).toContain("printf '%b' 'own\\n\\n");
		expect(r.jobs[0]!.command).not.toContain("leaked");
	});

	it("a top-level name is not a default: it is dropped, each item keeps its own name, nothing collides", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ name: "boss", tasks: [{ task: "zed task" }, { task: "b", name: "bee" }] }); // "alpha"/"beta" are the fake's own agents
		expect(result.entries.map((e) => e.name ?? e.error)).toEqual(["zed-task", "bee"]);
		expect(fake.requests.filter((q) => q.method === "agent.start").every((q) => q.params?.name !== "boss")).toBe(true);
	});
});

describe("herdr_launch still prompts itself", () => {
	it("the launch keeps its prompt step (the refactor did not move it)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const client: HerdrClient = createClient({ env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath } });
		const result = await launch(client, { task: "x", cwd: "/tmp" }, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", launches: r.launches, registry: new DispatchRegistry(), agentDir: "/tmp/agent", selfExtension: r.selfDir, git: NO_REPO });
		expect(result.blocked).toBe(false);
		expect(methods(fake)).toContain("agent.prompt");
	});
});

/** #59: the local git of a scratch repository: its toplevel and common dir, `origin/HEAD` → main, no branch yet (the launch picks the slug). */
function inRepoGit(repo: string): Git {
	const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	const inside = (cwd: string) => cwd === repo || cwd.startsWith(`${repo}/`);
	return {
		run: async (args, opts) => {
			if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return inside(opts.cwd) ? ok(`${repo}\n`) : { code: 128, stdout: "", stderr: "fatal: not a git repository" };
			if (args[0] === "rev-parse" && args[1] === "--path-format=absolute") return inside(opts.cwd) ? ok(`${repo}/.git\n`) : { code: 128, stdout: "", stderr: "fatal: not a git repository" };
			if (args[0] === "symbolic-ref") return inside(opts.cwd) ? ok("refs/remotes/origin/main\n") : { code: 1, stdout: "", stderr: "" };
			if (args[0] === "show-ref") return { code: 1, stdout: "", stderr: "" };
			return { code: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}` };
		},
	};
}

describe("herdr_delegate: worktree per item (#64)", () => {
	it("a batch of two, each on its own: an item with `worktree: true` + `setupCommand` goes through the launch's worktree path and its job carries the cleanup rule; an item with `worktree: false` launches in place, no cleanup", async () => {
		fake = await startFakeHerdr();
		const repo = mkdtempSync(join(tmpdir(), "herdr-delegate-repo-"));
		tmpDirs.push(repo);
		const r = rig(fake, { git: inRepoGit(repo) });
		const pane = new Promise<string>((resolve) => fake!.after("worktree.create", (_req, reply) => resolve((reply.result as { root_pane: { pane_id: string } }).root_pane.pane_id)));
		void pane.then((paneId) => fake!.scriptSetup(paneId, "OK", "added 1 package"));
		const result = await r.run({
			tasks: [
				{ task: "in a worktree", name: "wt-item", cwd: repo, worktree: true, setupCommand: "npm ci" },
				{ task: "in place", name: "plain-item", cwd: "/tmp", worktree: false },
			],
		});
		expect(result.entries.map((e) => e.error)).toEqual([undefined, undefined]);
		const [a, b] = result.entries as [DelegateEntry, DelegateEntry];
		// the launch's worktree path (#59): worktree.create at the convention path, the setup typed in its pane before agent.start
		expect(methods(fake).filter((m) => m === "worktree.create")).toHaveLength(1);
		expect(a.cwd).toBe(fake!.worktreeOf(a.workspaceId!)?.path);
		expect(a.cwd).toBe(join(process.env.HOME ?? "", ".local", "share", "herdr", "worktrees", basename(repo), "wt-item"));
		// (the second item's agent.start comes after; only the first item's order is looked at)
		expect(methods(fake).filter((m) => ["worktree.create", "pane.send_text", "pane.wait_for_output", "agent.start"].includes(m)).slice(0, 4)).toEqual(["worktree.create", "pane.send_text", "pane.wait_for_output", "agent.start"]);
		// its job applies the cleanup rule (D7): the checkout's path, the worktree's workspace, the base the launch resolved
		expect(r.jobs).toHaveLength(2);
		expect(r.jobs[0]!.description).toBe(`herdr_delegate wt-item (${a.cwd})`);
		expect(r.jobs[0]!.command).toContain(`wt=${shellQuote(a.cwd ?? "?")}`);
		expect(r.jobs[0]!.command).toContain(`\nws=${a.workspaceId ?? "?"}\n`);
		expect(r.jobs[0]!.command).toContain(`\nbase=main\n`);
		// #64: the repo and the branch (the worktree's name) for the `branch -d` after the removal
		expect(r.jobs[0]!.command).toContain(`\nrepo=${shellQuote(repo)}\n`);
		expect(r.jobs[0]!.command).toContain("\nbranch=wt-item\n");
		expect(r.jobs[0]!.command).toContain("worktree remove --workspace");
		// the other item: in place, nothing of a worktree in its job
		expect(b.cwd).toBe("/tmp");
		expect(r.jobs[1]!.command).not.toMatch(/WORKTREE_|worktree remove|tab create|\nwt=/);
	});

	it("the default still applies: inside a repo without `worktree` the item works in a worktree of its own (as herdr_launch does, #59)", async () => {
		fake = await startFakeHerdr();
		const repo = mkdtempSync(join(tmpdir(), "herdr-delegate-repo-"));
		tmpDirs.push(repo);
		const r = rig(fake, { git: inRepoGit(repo) });
		const result = await r.run({ tasks: [{ task: "x", cwd: repo, setupCommand: "none" }] });
		expect(result.entries[0]?.error).toBeUndefined();
		expect(methods(fake)).toContain("worktree.create");
		expect(r.jobs[0]!.command).toContain("worktree remove --workspace");
	});
});

describe("herdr_delegate: the job params — keep, timeoutMinutes (#61)", () => {
	it("`keep: true` at the top level is every item's default: the job keeps what was launched (the keep rounds in the command); an item opts out; the launch never sees the param", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ keep: true, tasks: [{ task: "one" }, { task: "two", keep: false }] });
		expect(result.entries.map((e) => e.error)).toEqual([undefined, undefined]);
		expect(r.jobs).toHaveLength(2);
		expect(r.jobs[0]).toMatchObject({ persistent: true, ttl_ms: MONITOR_MAX_TTL_MS });
		expect(r.jobs[0]).not.toHaveProperty("untilExit"); // every line is an event (#86), in both modes
		expect(r.jobs[0]!.command).toContain("while :;"); // the keep rounds
		expect(r.jobs[0]!.command).toContain(`echo 'KEPT ${result.entries[0]!.tabId}'`);
		expect(r.jobs[0]!.command).toContain(`agent wait "$name" --until working --until blocked`);
		expect(result.entries[0]).toMatchObject({ keep: true });
		expect(result.text).toContain("herdr_close");
		expect(r.jobs[1]).not.toHaveProperty("untilExit");
		expect(r.jobs[1]!.command).not.toContain("while :;");
		expect(result.entries[1]).not.toHaveProperty("keep");
		// The param belongs to the job, not to the launch: nothing of it reaches herdr's agent.start.
		expect(JSON.stringify(fake.requests)).not.toContain('"keep"');
	});

	it("`keep` is normalised like `timeoutMinutes`: only the boolean `true` keeps — a model bypassing the schema with `keep: \"yes\"` gets a one-shot job and no `keep` in the entry", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "one", keep: "yes" }] } as never);
		expect(result.entries.map((e) => e.error)).toEqual([undefined]);
		expect(result.entries[0]).not.toHaveProperty("keep");
		expect(r.jobs[0]).not.toHaveProperty("untilExit");
		expect(r.jobs[0]!.command).not.toContain("while :;");
	});

	it("`timeoutMinutes` is the job's own clock: minutes × 60, rounded up to the second, never a pi-monitor `timeout_ms`; an item overrides the top level", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.run({ timeoutMinutes: 2, tasks: [{ task: "one" }, { task: "two", timeoutMinutes: 1.5 * 60 }] });
		expect(r.jobs).toHaveLength(2);
		expect(r.jobs[0]!.command).toContain("deadline=$(( $(date +%s) + 120 ))");
		expect(r.jobs[1]!.command).toContain("deadline=$(( $(date +%s) + 5400 ))");
		for (const j of r.jobs) expect(j).not.toHaveProperty("timeout_ms");
	});

	it("a timeoutMinutes that is not a positive number is an error entry for that item only: nothing launched for it, no job; the others run", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const result = await r.run({ tasks: [{ task: "one" }, { task: "zero", timeoutMinutes: 0 }, { task: "negative", timeoutMinutes: -3 }, { task: "text", timeoutMinutes: "5" }, { task: "nan", timeoutMinutes: Number.NaN }] });
		expect(r.jobs).toHaveLength(1);
		expect(r.launches.live().map((l) => l.name)).toEqual(["one"]);
		expect(result.entries.map((e) => e.error)).toEqual([undefined, expect.stringContaining("timeoutMinutes"), expect.stringContaining("timeoutMinutes"), expect.stringContaining("timeoutMinutes"), expect.stringContaining("timeoutMinutes")]);
	});
});
