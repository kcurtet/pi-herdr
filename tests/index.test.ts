import { afterAll, afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import extension, { BUILDER_RECIPE, PROFILE_RULE } from "../index.ts";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { HerdrUnavailableError } from "../src/errors.ts";
import { userPresetsFile } from "../src/presets.ts";
import { socketTransport, type Transport } from "../src/transport/socket.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

import { fakeRegistry } from "./fake-model-registry.ts";
import { fakePi, type Registered } from "./fake-pi.ts";

let fake: FakeHerdr | undefined;
let cacheRootOf: string | undefined;
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const dir of CACHES.splice(0)) rmSync(dir, { recursive: true, force: true });
	cacheRootOf = undefined;
});
/** A temporary pi agent dir for every extension instance: the real user's config is never read by a test. */
const AGENT_DIR = mkdtempSync(join(tmpdir(), "herdr-index-"));
/** NUT-169: a temporary cache root for every extension instance — the launch files are written here, never under the real `~`. */
const CACHE_ROOT = mkdtempSync(join(tmpdir(), "herdr-cache-"));
afterAll(() => {
	rmSync(AGENT_DIR, { recursive: true, force: true });
	rmSync(CACHE_ROOT, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
const AGENT: Record<string, string> = { agentDir: AGENT_DIR, selfExtension: join(AGENT_DIR, "nowhere", "index.ts"), cacheRoot: CACHE_ROOT };
/** NUT-169: the launch file of this session's pane, under the temporary cache root. */
const LAUNCH_FILE = join(CACHE_ROOT, "herdr-tools", "launches", "w1:p1.json");

/** An extension in herdr over the fake: its own cache root (NUT-169), so no launch file leaks from one test into the next. */
function inHerdr(server: FakeHerdr, transport?: Transport, extra: Record<string, unknown> = {}) {
	const f = fakePi();
	cacheRootOf = freshCache();
	extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: server.socketPath }, cwd: "/tmp", ...AGENT, cacheRoot: cacheRootOf, transport, ...extra });
	return f;
}

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timeout waiting for the notifications");
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** Every method the fake has answered, in order. */
const methods = (): string[] => fake!.requests.map((r) => r.method);
/** Everything under a directory, recursively, sorted: what «nothing written» is asserted against. */
const tree = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
/** The text of a tool's reply. */
const text = (res: { content: { text: string }[] }): string => res.content[0]!.text;
/** Every hint of «this session made it» that `herdr_status` can print. */
const HINTS = /launched by this session|opened by this session|this session's run|watched/;

/** A fresh pi agent dir with what v1 left behind: the config file at its old path, holding keys that would be warned about if anything read them (#65: nothing does). */
function agentDirWithOldConfig(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-stateless-"));
	mkdirSync(join(dir, "extensions-config"));
	writeFileSync(join(dir, "extensions-config", "herdr-tools.json"), JSON.stringify({ topology: "pane", keepOpen: true, worktree: true, tiers: { frontier: { model: "someone/model" } }, "legacy-key": 1 }));
	return dir;
}
/** A fresh cache root for one test: what the launch files wrote is asserted against it alone. */
const CACHES: string[] = [];
function freshCache(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-cache-test-"));
	CACHES.push(dir);
	return dir;
}
const launchFile = (cacheRoot: string): string => join(cacheRoot, "herdr-tools", "launches", "w1:p1.json");
const launchFileNames = (cacheRoot: string): string[] => JSON.parse(readFileSync(launchFile(cacheRoot), "utf8")).records.map((r: { name: string }) => r.name);
/** NUT-169: one record as the file has it now — the re-adoption's effect is waited on here, never its request (the snapshot is answered before the file is rewritten). */
const fileRecord = (cacheRoot: string, name: string): { name: string; status: string; note?: string } | undefined => {
	const file = launchFile(cacheRoot);
	if (!existsSync(file)) return undefined;
	return (JSON.parse(readFileSync(file, "utf8")).records as { name: string; status: string; note?: string }[]).find((r) => r.name === name);
};

// v3 (#65, #94): the stateless tools — v1's nine stateless ones + herdr_layout (#57) + herdr_launch (#56) + herdr_agent (#93), in registration order. No job tool (D28).
const TOOL_NAMES = ["herdr_status", "herdr_read", "herdr_close", "herdr_open", "herdr_layout", "herdr_launch", "herdr_agent", "herdr_revive", "herdr_run", "herdr_keys", "herdr_send", "herdr_ask"];

describe("the tool list (#65): stateless", () => {
	it("loads with the twelve tools and nothing else: no herdr_dispatch / herdr_unwatch / herdr_delegate / herdr_watch, no /herdr command, no session handler, no message, nothing read or written under the agent dir — an old config file is ignored", () => {
		const agentDir = agentDirWithOldConfig();
		const cacheRoot = freshCache();
		try {
			const before = tree(agentDir);
			const f = fakePi();
			extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: "/nonexistent/herdr.sock" }, cwd: "/tmp", agentDir, selfExtension: join(agentDir, "nowhere", "index.ts"), cacheRoot });
			expect([...f.tools.keys()]).toEqual(TOOL_NAMES);
			expect(f.tools.has("herdr_dispatch")).toBe(false);
			expect(f.tools.has("herdr_unwatch")).toBe(false);
			expect(f.tools.has("herdr_delegate")).toBe(false);
			expect(f.tools.has("herdr_watch")).toBe(false);
			expect(f.commands.size).toBe(0);
			// Nothing re-arms at session_start (#65): there is no handler for either event, so neither can be emitted.
			expect([...f.handlers.keys()]).toEqual([]);
			expect(f.sendMessage).not.toHaveBeenCalled();
			expect(f.appendEntry).not.toHaveBeenCalled();
			expect(tree(agentDir)).toEqual(before);
			// The file is still there, untouched: ignored, not migrated, not deleted.
			expect(before).toEqual(["extensions-config", "extensions-config/herdr-tools.json"]);
			// NUT-169: no file, so nothing was asked of herdr and nothing was armed.
			expect(readdirSync(cacheRoot)).toEqual([]);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});

	it("NUT-169: a launch's record outlives the instance — written under the cache root, never the agent dir; after a /reload the new instance re-adopts it: the settle is still told, herdr_status hints it, herdr_close closes it without force, and the file goes with the last close", async () => {
		// These NUT-169 glue tests ask a workspace of its own: they are about the launch file's lifecycle, and the launch's default is a tab since NUT-175 (the «two panes» test below rides the default).
		fake = await startFakeHerdr();
		const agentDir = agentDirWithOldConfig();
		const cacheRoot = freshCache();
		try {
			const before = tree(agentDir);
			const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
			const agent = { cwd: "/tmp", agentDir, selfExtension: join(agentDir, "nowhere", "index.ts"), cacheRoot, watchPollMs: 20 };
			const first = fakePi();
			extension(first.pi, { env, ...agent });
			const launched = await first.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
			const { name, paneId, workspaceId } = launched.details as { name: string; paneId: string; workspaceId: string };
			expect(tree(agentDir)).toEqual(before);
			expect(first.appendEntry).not.toHaveBeenCalled();
			expect(text(await first.tools.get("herdr_status")!.execute("s1", { lines: 0 }))).toMatch(HINTS);
			// The record is on disk, whole, under this pane's file alone.
			expect(launchFileNames(cacheRoot)).toEqual([name]);
			expect(JSON.parse(readFileSync(launchFile(cacheRoot), "utf8")).records[0]).toMatchObject({ name, paneId, workspaceId, topology: "workspace", prompted: true, status: "live" });
			// The /reload: the old instance's watcher stops, a new one loads over the same herdr, the same pane.
			await first.handlers.get("session_shutdown")!({ reason: "reload" }, undefined);
			const again = fakePi();
			extension(again.pi, { env, ...agent });
			// The re-adoption asked herdr who lives; what it found is this session's again, and watched.
			await until(() => again.handlers.has("session_shutdown"));
			expect(fake.requests.filter((r) => r.method === "session.snapshot").length).toBeGreaterThanOrEqual(1);
			const status = await again.tools.get("herdr_status")!.execute("s2", { lines: 0 });
			expect(text(status)).toContain(`● ${name} `);
			expect(text(status)).toMatch(HINTS);
			// The notice still arrives at the settle.
			fake.setStatus(paneId, "idle");
			await until(() => again.sent.length > 0);
			expect(again.sent.map((m) => m.message.content.split("\n")[0])).toEqual([`SETTLED idle ${name} ${paneId}`]);
			expect(again.sent[0]?.options).toEqual({ triggerTurn: true });
			// And the close is this session's: no force.
			const closed = await again.tools.get("herdr_close")!.execute("c1", { targets: [name] });
			expect(text(closed)).toBe(`${name} closed (workspace ${workspaceId})`);
			expect(existsSync(launchFile(cacheRoot))).toBe(false);
			expect(tree(agentDir)).toEqual(before);
			await again.handlers.get("session_shutdown")!({ reason: "quit" }, undefined);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});

	it("NUT-169: after a /reload, a record whose agent is gone is kept with the in-session GONE shape — not armed, not told, still this session's: herdr_close closes it by name without force, and its file goes with it", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
		const agent = { cwd: "/tmp", ...AGENT, cacheRoot, watchPollMs: 20 };
		const first = fakePi();
		extension(first.pi, { env, ...agent });
		const launched = await first.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
		const { name, paneId, workspaceId } = launched.details as { name: string; paneId: string; workspaceId: string };
		await first.handlers.get("session_shutdown")!({ reason: "reload" }, undefined);
		// The agent left herdr while nobody watched (pi exited: the pane stays, the agent is gone).
		fake.removeAgent(paneId);
		const again = fakePi();
		extension(again.pi, { env, ...agent });
		// The effect, not the request: the re-adoption found nobody by that name and said so in the file.
		await until(() => fileRecord(cacheRoot, name)?.status === "gone");
		// Kept, gone: no timer armed, nothing told — and still ours.
		expect([...again.handlers.keys()]).toEqual([]);
		expect(again.sendMessage).not.toHaveBeenCalled();
		expect(fileRecord(cacheRoot, name)).toMatchObject({ name, status: "gone" });
		const closed = await again.tools.get("herdr_close")!.execute("c1", { targets: [name] });
		expect(text(closed)).toBe(`${name} closed (workspace ${workspaceId})`);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: workspaceId }]);
		expect(existsSync(launchFile(cacheRoot))).toBe(false);
	});

	// NUT-48: the registry is pi's own, through the tool's execution context (`ctx.modelRegistry`) — the extension runs inside pi, nothing shells out.
	it("NUT-48: `model` is resolved through ctx.modelRegistry before anything is created; without a reachable registry a model is refused, never passed on unchecked", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake, undefined, { presetsDir: join(import.meta.dirname, "..", "presets") });
		const methods = (): string[] => fake!.requests.map((r) => r.method);
		await expect(f.tools.get("herdr_launch")!.execute("l1", { task: "x", cwd: "/tmp", model: "nope/xyz" }, undefined, undefined, { modelRegistry: fakeRegistry() })).rejects.toThrow(/model — nope\/xyz is not known to pi.*nothing was launched$/);
		await expect(f.tools.get("herdr_launch")!.execute("l0", { task: "build x", cwd: "/tmp", model: "acme/one" })).rejects.toThrow(/^herdr-tools: herdr_launch model — pi's model registry is not reachable from this session: acme\/one cannot be checked — nothing was launched$/);
		expect(methods()).toEqual([]);
		const launched = await f.tools.get("herdr_launch")!.execute("l2", { task: "build x", cwd: "/tmp", model: "acme/one" }, undefined, undefined, { modelRegistry: fakeRegistry() });
		expect((launched.details as { name: string }).name).toBe("build");
	});

	// The seam of the registry in the injection (`HerdrToolsDeps.modelRegistry`): a preset without a role hands its own `model` to the launch, and the launch checks it.
	it("NUT-48: through the injected registry, a user preset's unknown model is refused by herdr_agent before anything is created", async () => {
		fake = await startFakeHerdr();
		mkdirSync(dirname(userPresetsFile(AGENT_DIR)), { recursive: true });
		writeFileSync(userPresetsFile(AGENT_DIR), JSON.stringify({ mine: { description: "mine", model: "nope/xyz" } }));
		const f = inHerdr(fake, undefined, { presetsDir: join(import.meta.dirname, "..", "presets"), modelRegistry: fakeRegistry() });
		await expect(f.tools.get("herdr_agent")!.execute("a1", { preset: "mine", task: "build x", cwd: "/tmp" })).rejects.toThrow(/^herdr-tools: herdr_agent model — nope\/xyz is not known to pi: unknown provider "nope" \(known: acme\/one, acme\/two, other\/two, p\/m, q\/n\) — nothing was launched$/);
		expect(fake.requests.map((r) => r.method)).toEqual([]);
	});

	it("NUT-169: the same for a worktree launch — after the /reload herdr_close by name removes the worktree and closes its workspace, without force, and the file goes", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		// A real repo with one commit: the launch's cwd; the worktree is asked (NUT-179: no key, no worktree), and the fake creates it (in its snapshot).
		const repo = mkdtempSync(join(tmpdir(), "herdr-gone-repo-"));
		const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
		git("init", "-q", "-b", "main");
		git("commit", "-q", "--allow-empty", "-m", "base");
		try {
			const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
			const agent = { cwd: repo, ...AGENT, cacheRoot, watchPollMs: 20 };
			const first = fakePi();
			extension(first.pi, { env, ...agent });
			const launched = await first.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", worktree: true, topology: "workspace" });
			const { name, paneId, workspaceId } = launched.details as { name: string; paneId: string; workspaceId: string };
			expect(launched.details).toMatchObject({ branch: name });
			await first.handlers.get("session_shutdown")!({ reason: "reload" }, undefined);
			fake.removeAgent(paneId);
			const again = fakePi();
			extension(again.pi, { env, ...agent });
			await until(() => fileRecord(cacheRoot, name)?.status === "gone");
			expect([...again.handlers.keys()]).toEqual([]);
			const closed = await again.tools.get("herdr_close")!.execute("c1", { targets: [name] });
			expect(text(closed)).toMatch(new RegExp(`^worktree ${name} removed \\(branch ${name} [^)]*\\); ${name} closed \\(workspace ${workspaceId} · ${name}\\)$`));
			expect(fake.requests.filter((q) => q.method === "worktree.remove").map((q) => q.params)).toEqual([{ workspace_id: workspaceId }]);
			expect(existsSync(launchFile(cacheRoot))).toBe(false);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("NUT-169: two sessions in two panes never mix records — each file carries only what its pane launched", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		try {
			const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
			const agent = { cwd: "/tmp", ...AGENT, cacheRoot, watchPollMs: 20 };
			const one = fakePi();
			extension(one.pi, { env, ...agent });
			const a = (await one.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp" })).details as { name: string };
			const two = fakePi();
			extension(two.pi, { env: { ...env, HERDR_PANE_ID: "w1:p2" }, ...agent });
			const b = (await two.tools.get("herdr_launch")!.execute("l2", { task: "otro encargo", cwd: "/tmp" })).details as { name: string };
			expect(launchFileNames(cacheRoot)).toEqual([a.name]);
			const other = JSON.parse(readFileSync(join(cacheRoot, "herdr-tools", "launches", "w1:p2.json"), "utf8")).records.map((r: { name: string }) => r.name);
			expect(other).toEqual([b.name]);
			await one.handlers.get("session_shutdown")!({ reason: "quit" }, undefined);
			await two.handlers.get("session_shutdown")!({ reason: "quit" }, undefined);
		} finally {
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});

	it("NUT-169: without HERDR_PANE_ID nothing is written: no file, whatever is launched", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		try {
			const f = fakePi();
			extension(f.pi, { env: { HERDR_ENV: "1", HERDR_SOCKET_PATH: fake.socketPath, HOME: "/home/kx" }, ...AGENT, cacheRoot });
			await f.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
			expect(readdirSync(cacheRoot)).toEqual([]);
		} finally {
			rmSync(cacheRoot, { recursive: true, force: true });
		}
	});

	it("NUT-169: a record whose creation never answered (the instance died mid-launch) is re-adopted unlocated — never armed — and herdr_close closes what it made by its label, without force", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath };
		const agent = { cwd: "/tmp", ...AGENT, cacheRoot, watchPollMs: 20 };
		const first = fakePi();
		extension(first.pi, { env, ...agent });
		const launched = await first.tools.get("herdr_launch")!.execute("l1", { task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
		const { name, workspaceId } = launched.details as { name: string; workspaceId: string };
		await first.handlers.get("session_shutdown")!({ reason: "reload" }, undefined);
		// The file as a dying instance leaves it: the record as `add` wrote it, before the creation's answer (no ids, never prompted) — while its workspace exists.
		const file = launchFile(cacheRoot);
		const doc = JSON.parse(readFileSync(file, "utf8")) as { records: Record<string, unknown>[] };
		for (const key of ["targetId", "paneId", "tabId", "workspaceId", "prompted", "promptedAt", "note"]) delete doc.records[0]![key];
		writeFileSync(file, JSON.stringify(doc));
		const again = fakePi();
		extension(again.pi, { env, ...agent });
		// The effect, not the request: the re-adoption marked it unlocated, in the file.
		await until(() => fileRecord(cacheRoot, name)?.note !== undefined);
		expect(fileRecord(cacheRoot, name)?.note).toBe("the instance died before its creation answered");
		expect([...again.handlers.keys()]).toEqual([]);
		// Nothing by id, everything by the label: the workspace carries the agent's name.
		const closed = await again.tools.get("herdr_close")!.execute("c1", { targets: [name] });
		expect(text(closed)).toBe(`${name} closed (workspace ${workspaceId})`);
		expect(fake.requests.filter((q) => q.method === "workspace.close").map((q) => q.params)).toEqual([{ workspace_id: workspaceId }]);
		expect(existsSync(file)).toBe(false);
	});
});

describe("extension glue: NUT-150, one pane of an opened workspace", () => {
	it("herdr_open workspace → herdr_close by the pane id closes that pane alone, without force, the workspace stays; a herdr_layout split inside it is this session's too; after a /reload both are still closable by pane id, and the file goes with the last close", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake!.socketPath };
		const agent = { cwd: "/tmp", ...AGENT, cacheRoot };
		const first = fakePi();
		extension(first.pi, { env, ...agent });
		const opened = await first.tools.get("herdr_open")!.execute("o1", { topology: "workspace", cwd: "/tmp", label: "scratch" });
		const { workspaceId, paneId } = opened.details as { workspaceId: string; paneId: string };
		expect(workspaceId).toBe("w3");
		// A second pane through the tool: recorded with the opening (origin split).
		await first.tools.get("herdr_layout")!.execute("l1", { action: "split", pane: paneId });
		const splitPane = fake!.snapshot().panes.find((p) => p.workspace_id === workspaceId && p.pane_id !== paneId)!.pane_id;
		const openings = (): { targetId: string; panes: { paneId: string; origin: string }[] }[] => JSON.parse(readFileSync(launchFile(cacheRoot), "utf8")).openings;
		expect(openings()).toEqual([expect.objectContaining({ kind: "opening", targetId: "w3", panes: [{ paneId, origin: "open" }, { paneId: splitPane, origin: "split" }] })]);
		// The pane alone, without force; the workspace stays with the other pane.
		expect(text(await first.tools.get("herdr_close")!.execute("c1", { targets: [paneId] }))).toBe(`${paneId} closed (pane of workspace ${workspaceId})`);
		expect(fake!.snapshot().workspaces.map((w) => w.workspace_id)).toContain(workspaceId);
		expect(openings()[0]?.panes).toEqual([{ paneId: splitPane, origin: "split" }]);
		// The /reload: a new instance over the same file and the same herdr — the opening is re-adopted (the snapshot it asks is awaited on).
		const again = fakePi();
		extension(again.pi, { env, ...agent });
		const before = fake!.requests.filter((r) => r.method === "session.snapshot").length;
		await until(() => fake!.requests.filter((r) => r.method === "session.snapshot").length > before);
		expect(text(await again.tools.get("herdr_close")!.execute("c2", { targets: [splitPane] }))).toBe(`${splitPane} closed (pane of workspace ${workspaceId}) · workspace ${workspaceId} closed (it was left empty)`);
		expect(existsSync(launchFile(cacheRoot))).toBe(false);
		expect(fake!.snapshot().workspaces.map((w) => w.workspace_id)).not.toContain(workspaceId);
		// The rule is said once, where the model reads it.
		expect(first.tools.get("herdr_close")!.description).toMatch(/closes alone by its pane_id, without force/);
	});

	it("NUT-150: after a /reload an opened workspace is closable by its id without force, and a pane herdr no longer has is dropped at load", async () => {
		fake = await startFakeHerdr();
		const cacheRoot = freshCache();
		const env = { ...IN_HERDR, HERDR_SOCKET_PATH: fake!.socketPath };
		const agent = { cwd: "/tmp", ...AGENT, cacheRoot };
		const first = fakePi();
		extension(first.pi, { env, ...agent });
		const opened = await first.tools.get("herdr_open")!.execute("o1", { topology: "workspace", cwd: "/tmp", label: "scratch" });
		const { workspaceId, paneId } = opened.details as { workspaceId: string; paneId: string };
		await first.tools.get("herdr_layout")!.execute("l1", { action: "split", pane: paneId });
		// Closed by hand meanwhile.
		fake!.removePane(paneId);
		const again = fakePi();
		extension(again.pi, { env, ...agent });
		const before = fake!.requests.filter((r) => r.method === "session.snapshot").length;
		await until(() => fake!.requests.filter((r) => r.method === "session.snapshot").length > before);
		const openings = JSON.parse(readFileSync(launchFile(cacheRoot), "utf8")).openings as { panes: { paneId: string }[] }[];
		expect(openings[0]?.panes.map((p) => p.paneId)).toEqual(["w3:p2"]);
		expect(text(await again.tools.get("herdr_close")!.execute("c2", { targets: [workspaceId] }))).toBe(`w3 closed (workspace ${workspaceId})`);
		expect(existsSync(launchFile(cacheRoot))).toBe(false);
	});
});

describe("extension glue", () => {
	it("registers the twelve tools with $id schemas and model-facing descriptions", () => {
		const f = fakePi();
		extension(f.pi, { env: {}, ...AGENT });
		expect([...f.tools.keys()]).toEqual(TOOL_NAMES);
		const status = f.tools.get("herdr_status")!;
		expect(status.parameters.$id).toBe("HerdrStatusParams");
		expect(status.parameters.required).toBeUndefined();
		expect(status.description).toMatch(/scope/);
		expect(status.description).toMatch(/lines/);
		const read = f.tools.get("herdr_read")!;
		expect(read.parameters.$id).toBe("HerdrReadParams");
		expect(read.parameters.required).toEqual(["target"]);
		expect(read.description).toMatch(/pane_id/);
		expect(read.description).toMatch(/200/);
		// The shared agent params, as the launch and every delegate item take them: the builtin tiers, never a config file.
		const launch = f.tools.get("herdr_launch")!;
		expect(launch.parameters.$id).toBe("HerdrLaunchParams");
		expect(launch.parameters.required).toBeUndefined();
		// NUT-169: the one thing a launch persists is its record — never «en memoria de esta sesión» alone.
		expect(launch.description).toMatch(/persists is the launch record, in the launch file/);
		expect(launch.description).not.toMatch(/memoria de esta sesión/);
		const properties = launch.parameters.properties as Record<string, { description?: string; anyOf?: { const?: string; type?: string; items?: unknown; minItems?: number }[] }>;
		expect(properties.tier?.anyOf?.map((v) => v.const)).toEqual(["frontier", "standard", "fast"]);
		expect(properties.thinking?.anyOf?.map((v) => v.const)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(properties.skills).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "array" }] });
		expect(properties.extensions?.description).toMatch(/herdr's state integration and this very extension/);
		// D1 (NUT-63): an explicit list owns the list — the consequence is said in the description, for the model that passes one.
		expect(properties.extensions?.description).toMatch(/nothing is injected behind/);
		expect(properties.extensions?.description).toMatch(/without the mailbox trailer.*the watcher still reports its settling; close it with herdr_close by its name/);
		expect(properties.extensions?.description).not.toMatch(/force:true by its id|does not report its state/);
		// #65: no config file and no `/herdr` command left in the model-facing text.
		expect(JSON.stringify(launch.parameters)).not.toMatch(/herdr-tools\.json|`\/herdr`/);
		// NUT-183: the setup line refuses a background `&` — said by meaning (the `&`, a background command, no certification), never by wording. herdr_agent has no setupCommand parameter: its setup is the lockfile's.
		expect(properties.setupCommand?.description).toMatch(/`&`[^.]*background[^.]*certif/);
		// herdr_agent (#93): the preset is the one required field; what it may pass on top is little.
		const agentTool = f.tools.get("herdr_agent")!;
		expect(agentTool.parameters.$id).toBe("HerdrAgentParams");
		expect(agentTool.parameters.required).toEqual(["preset"]);
		expect(Object.keys(agentTool.parameters.properties)).toEqual(["preset", "task", "taskRef", "cwd", "name", "worktree", "timeout", "skills", "profile"]);
		// NUT-199: a role by name — `profile` on both launch tools, `tools` (pi's `--tools`) on herdr_launch; the rule is said once (PROFILE_RULE) wherever the model reads about it.
		expect(properties.profile?.description).toContain(PROFILE_RULE);
		expect(properties.profile?.description).toMatch(/profiles\/<role>\.md` under the agent directory/);
		expect(properties.profile?.description).toMatch(/unknown role is an error listing the known ones with their descriptions/);
		expect(properties.tools).toMatchObject({ type: "array", items: { type: "string" }, minItems: 1 });
		// NUT-171: `skills` is the exception among the explicit fields — added to the preset's, not a replacement; resolved by the launch.
		const agentProps = agentTool.parameters.properties as Record<string, { description?: string; type?: string; items?: { type: string }; minItems?: number }>;
		expect(agentProps.profile?.description).toContain(PROFILE_RULE);
		expect(agentProps.profile?.description).toMatch(/the preset keeps the launch shape/);
		// NUT-205: a preset carries its role — the default of `profile`; the call's wins; the role file is the one home of the thinking level.
		expect(agentTool.description).toMatch(/shipped preset names its role/);
		expect(agentProps.profile?.description).toMatch(/defaults to the preset's/);
		expect(agentTool.description).toMatch(/one home of the thinking level/);
		expect(agentProps.skills).toMatchObject({ type: "array", items: { type: "string" }, minItems: 1 });
		// It is herdr_launch's list arm exactly — the arm found by its shape, never by position, so its disappearance throws instead of comparing the wrong one.
		const listArm = properties.skills?.anyOf?.find((arm) => arm.type === "array")!;
		expect(agentProps.skills).toMatchObject({ type: "array", items: listArm.items, minItems: listArm.minItems });
		expect(agentProps.skills?.description).toMatch(/added to the preset's skills/i);
		expect(agentProps.skills?.description).toMatch(/resolved at launch/);
		expect(agentTool.description).toMatch(/worktree, timeout\) wins; `skills` is added to the preset's/);
		expect(agentTool.description).toMatch(/presets\.json/);
		expect(agentTool.description).toMatch(/no reload/);
		expect(agentTool.description).toMatch(/idle/);
		// NUT-148, NUT-179: the builder recipe is the rule, said once (BUILDER_RECIPE) wherever the model reads about the worktree — herdr_launch's parameter and description, herdr_agent's parameter and description. Its clauses are pinned here by meaning, never its wording copied.
		const claims: [string, RegExp][] = [
			["with the worker preset, from the main checkout", /`worker` preset[\s\S]*main checkout/],
			["its own worktree, nested workspace", /own worktree[\s\S]*nested/],
			["never by hand", /worktrees are never created by hand/],
		];
		for (const [claim, re] of claims) expect(BUILDER_RECIPE, claim).toMatch(re);
		const said: [string, string | undefined][] = [
			["herdr_launch worktree", properties.worktree?.description],
			["herdr_launch description", launch.description],
			["herdr_agent worktree", agentProps.worktree?.description],
			["herdr_agent description", agentTool.description],
		];
		for (const [where, text] of said) expect(text, where).toContain(BUILDER_RECIPE);
		// NUT-179: a raw launch creates no worktree unless asked — said where the model reads the flag, never as on by default.
		expect(properties.worktree?.description).toMatch(/`false` by default — a tab of this session's workspace/);
		expect(properties.worktree?.description).toMatch(/only when the call says `worktree: true`|`true` gives the agent its own worktree/);
		expect(launch.description).toMatch(/the exception, for a role without a preset/);
		expect(launch.description).toMatch(/only when the call says `worktree: true`/);
		for (const [where, text] of said.filter(([where]) => where.startsWith("herdr_launch"))) expect(text, where).not.toMatch(/worktree[^.]*\(by default|by default when cwd|by default if cwd/);
		expect(JSON.stringify([...f.tools.values()].map((t) => t.description))).not.toMatch(/herdr-tools\.json|`\/herdr`|herdr_dispatch|herdr_unwatch/);
		// No model-facing text cites a ticket: the numbers mean nothing to the model (descriptions and every parameter's).
		const modelFacing = [...f.tools.values()].flatMap((t) => [t.description, ...Object.values((t.parameters.properties ?? {}) as Record<string, { description?: string }>).map((p) => p.description ?? "")]);
		expect(modelFacing.filter((text) => /#\d+[:.)]/.test(text))).toEqual([]);
		expect(f.commands.size).toBe(0);
		const close = f.tools.get("herdr_close")!;
		expect(close.parameters.$id).toBe("HerdrCloseParams");
		expect(close.parameters.required).toEqual(["targets"]);
		expect(close.description).toMatch(/launched with herdr_agent or herdr_launch/);
		// The D7 rule is told to the model where it reads it: a dirty or unmerged worktree stays open, the record stays live.
		expect(close.description).toMatch(/worktree only if the checkout is clean and the branch is at its base; otherwise it stays open with the reason and the record stays live/);
		expect((close.parameters.properties!.targets as { description: string }).description).toMatch(/NOT closed — worktree kept/);
		expect(close.description).toMatch(/force:true/);
		expect(Object.keys(close.parameters.properties).sort()).toEqual(["force", "targets"]);
		const open = f.tools.get("herdr_open")!;
		expect(open.parameters.$id).toBe("HerdrOpenParams");
		expect(open.parameters.required).toBeUndefined();
		expect(open.description).toMatch(/without stealing the focus/);
		const layout = f.tools.get("herdr_layout")!;
		expect(layout.parameters.$id).toBe("HerdrLayoutParams");
		expect(layout.parameters.required).toEqual(["action"]);
		expect((layout.parameters.properties as Record<string, { anyOf?: { const?: string }[] }>).action?.anyOf?.map((v) => v.const)).toEqual([
			"move",
			"swap",
			"resize",
			"zoom",
			"split",
			"rename",
			"focus",
		]);
		expect(layout.description).toMatch(/as herdr_status prints them/);
		expect(layout.description).toMatch(/Never closes, restarts or interrupts anything/);
		const run = f.tools.get("herdr_run")!;
		expect(run.parameters.$id).toBe("HerdrRunParams");
		expect(run.parameters.required).toEqual(["command"]);
		expect(run.description).toMatch(/TIMEOUT/);
		// NUT-57: the wait matches the clean lines (herdr_read's cleaning), ends at the agent's settle, and points a longer wait at `monitor`.
		expect(run.description).toMatch(/the same cleaning as herdr_read/);
		expect(run.description).toMatch(/after working since the command, it is idle\|done\|blocked with nothing matched, the wait ends there \(no match; the agent ended up <state>\)/);
		expect(run.description).toMatch(/`monitor` over a launched agent/);
		// NUT-237: the revive — the record is the source, the session exact, never --continue, one frame in front of the text, the watcher re-armed.
		const reviveTool = f.tools.get("herdr_revive")!;
		expect(reviveTool.parameters.$id).toBe("HerdrReviveParams");
		expect(reviveTool.parameters.required).toEqual(["name", "text"]);
		expect(Object.keys(reviveTool.parameters.properties).sort()).toEqual(["name", "session", "text", "timeout"]);
		expect(reviveTool.parameters.additionalProperties).toBe(false);
		expect(reviveTool.description).toMatch(/record of `name` is the source/);
		expect(reviveTool.description).toMatch(/never a new worktree/);
		expect(reviveTool.description).toMatch(/SAME name/);
		expect(reviveTool.description).toMatch(/--session <sessionId>` resumes the exact session/);
		expect(reviveTool.description).toMatch(/never `--continue`/);
		expect(reviveTool.description).toMatch(/\[revived by <you>/);
		expect(reviveTool.description).toMatch(/old clock does not carry over/);
		expect(reviveTool.description).toMatch(/names the branch's merge/);
		// R4 (NUT-246): idle and done agents are revivable — a new turn in their pane, said once, with its frame.
		expect(reviveTool.description).toMatch(/idle and done agents are revivable \(a new turn in their pane\)/);
		expect(reviveTool.description.match(/new turn in its pane <id>/g)).toHaveLength(1);
		expect(reviveTool.description).toMatch(/your previous run settled; the text below is a new turn in this pane/);
		expect(reviveTool.description).toMatch(/the watcher follows the record as after herdr_launch/);
		expect((reviveTool.parameters.properties!.text as { description: string }).description).toMatch(/you start without your previous context/);
		const keys = f.tools.get("herdr_keys")!;
		expect(keys.parameters.$id).toBe("HerdrKeysParams");
		expect(keys.parameters.required).toEqual(["target", "keys"]);
		expect(keys.description).toMatch(/ctrl\+c/);
		// NUT-193: the one sentence of the spec on keys and run, and closed schemas — pi rejects `force` as an unknown argument only when the schema says so.
		expect(keys.description).toMatch(/A target of another session .* ask its orchestrator to relay \(there is no force\)/);
		expect(run.description).toMatch(/A target of another session .* ask its orchestrator to relay \(there is no force\)/);
		for (const tool of [keys, run]) {
			expect(tool.parameters.additionalProperties).toBe(false);
			expect(tool.parameters.properties).not.toHaveProperty("force");
		}
		const send = f.tools.get("herdr_send")!;
		expect(send.parameters.$id).toBe("HerdrSendParams");
		expect(send.parameters.required).toEqual(["to", "text"]);
		// NUT-190: `requestId` is optional on both — nothing else is required, nothing else is known.
		expect(Object.keys(send.parameters.properties).sort()).toEqual(["requestId", "text", "to"]);
		// The honest contract, in the description: not RPC, what a working receiver does, what a blocked one gets (D27: an error, no queue).
		expect(send.description).toMatch(/WITHOUT waiting for an answer/);
		expect(send.description).toMatch(/\[Message from /);
		expect(send.description).toMatch(/replaces the instruction/);
		expect(send.description).toMatch(/blocked or starting → error \(D27: no queue/);
		expect(send.description).not.toMatch(/queue \(taskId|queued|interrupt|pi-monitor/);
		// NUT-191: the one sentence of the spec, and a closed schema — pi rejects `force` as an unknown argument only when the schema says so (pinned against pi's own validator below).
		expect(send.description).toMatch(/ask its orchestrator to relay/);
		expect(send.description).toMatch(/no force/);
		expect(send.parameters.additionalProperties).toBe(false);
		// NUT-192: the same sentence and the same closed schema on herdr_ask.
		const askTool = f.tools.get("herdr_ask")!;
		expect(askTool.description).toMatch(/ask its orchestrator to relay/);
		expect(askTool.parameters.additionalProperties).toBe(false);
		expect(send.parameters.properties).not.toHaveProperty("force");
		const ask = f.tools.get("herdr_ask")!;
		expect(ask.parameters.$id).toBe("HerdrAskParams");
		expect(ask.parameters.required).toEqual(["to", "text"]);
		expect(ask.parameters.properties.requestId).toMatchObject({ type: "string" });
		expect(ask.parameters.required).not.toContain("requestId");
		expect(ask.parameters.properties.timeoutMs).toMatchObject({ minimum: 1, maximum: 300_000 });
		expect(ask.description).toMatch(/NOT RPC/);
		expect(ask.description).toMatch(/last turn/);
		expect(ask.description).toMatch(/both accepted/);
		expect(ask.description).toMatch(/cuts any deadlock/);
	});

	it("herdr_run's details carry the settle (NUT-57): `settled` names the state the pane's agent ended in; `null` when a line matched", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		// The own pane gets an agent that works, then is idle, with nothing matching: the wait ends at the settle.
		let reads = 0;
		fake.after("pane.read", (req) => {
			const paneId = String(req.params.pane_id);
			const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha")!;
			const { name: _name, title: _title, ...record } = alpha;
			if (++reads <= 2) {
				const status = reads === 1 ? "working" : "idle";
				const snapshot = fake!.snapshot();
				fake!.setSnapshot({ ...snapshot, agents: [...snapshot.agents.filter((a) => a.pane_id !== paneId), { ...record, pane_id: paneId, agent_status: status }] });
			}
		});
		const run = f.tools.get("herdr_run")!;
		const settled = await run.execute("r1", { command: "pi", waitOutput: { match: "never appears", timeoutMs: 20_000 } });
		expect(settled.details).toMatchObject({ own: true, closed: true, timedOut: false, settled: "idle", matchedLine: null });
		// A line that matches ends the wait by itself: nothing settled.
		fake!.after("pane.split", (_req, reply) => {
			const result = "result" in reply ? reply.result : undefined;
			const pane = result && typeof result === "object" && "pane" in result ? (result.pane as { pane_id?: unknown }).pane_id : undefined;
			if (typeof pane === "string") fake!.setReads({ ...fake!.reads(), [pane]: " listo\n(done)" });
		});
		reads = 2;
		const matched = await run.execute("r2", { command: "npm test", waitOutput: { match: "listo", timeoutMs: 20_000 } });
		expect(matched.details).toMatchObject({ own: true, closed: true, timedOut: false, settled: null, matchedLine: " listo" });
	});

	it("sin HERDR_ENV: nothing at start (no handler, no message); the tools are registered all the same and calling them fails with the clear error", async () => {
		const f = fakePi();
		extension(f.pi, { env: { HOME: "/home/kx" }, ...AGENT });
		expect([...f.handlers.keys()]).toEqual([]);
		expect(f.sendMessage).not.toHaveBeenCalled();
		expect(f.tools.size).toBe(TOOL_NAMES.length);
		await expect(f.tools.get("herdr_status")!.execute("c1", {})).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		await expect(f.tools.get("herdr_read")!.execute("c2", { target: "alpha" })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		await expect(f.tools.get("herdr_close")!.execute("c4", { targets: ["x"] })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		await expect(f.tools.get("herdr_send")!.execute("c5", { to: "beta", text: "hola" })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		await expect(f.tools.get("herdr_ask")!.execute("c6", { to: "beta", text: "¿?" })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		await expect(f.tools.get("herdr_launch")!.execute("c7", { cwd: "/tmp" })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		// NUT-237: the revive reads the record first; without herdr it is refused like every launch, nothing closed.
		await expect(f.tools.get("herdr_revive")!.execute("c8", { name: "builder", text: "continue" })).rejects.toThrow(/herdr-tools: herdr_revive name "builder" — no launch of this session is named "builder"/);
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("herdr_send / herdr_ask through the glue: the framed text reaches the receiver, the answer is its turn; a blocked receiver is an error, nothing is typed (D27)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		// NUT-191: this session sits in beta's cwd — the cwd rule admits it; from another directory the send is refused (the admission test below).
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/home/kx/dev/nyx", ...AGENT });
		const sent = await f.tools.get("herdr_send")!.execute("s1", { to: "beta", text: "para cuando" });
		expect(sent.content).toEqual([{ type: "text", text: "Sent to beta (w2:p1, idle): delivered — it processes it as a new turn." }]);
		expect(sent.details).toMatchObject({ to: "beta", target: "beta", paneId: "w2:p1", sent: "[Message from alpha w1:p1] para cuando" });
		fake.setReads({
			...fake.reads(),
			"w2:p1": " [Question from alpha w1:p1 — answer briefly now; your answer is delivered to alpha] ¿2+2?\n 4\n ~/dev/nyx (main)\n ↑44k ↓19k R655k CH98.3% $0.318 4.8%/1.0M (auto)   (zai) glm-5.4 •",
		});
		const asking = f.tools.get("herdr_ask")!.execute("a1", { to: "beta", text: "¿2+2?" });
		await until(() => fake!.requests.some((r) => r.method === "agent.prompt" && r.params.wait !== undefined));
		fake.setStatus("w2:p1", "working");
		fake.setStatus("w2:p1", "done");
		const answered = await asking;
		expect(answered.content).toEqual([{ type: "text", text: "Answer from beta (w2:p1, done):\n\n4" }]);
		expect(answered.details).toMatchObject({ to: "beta", outcome: "answered", state: "done", answer: "4" });
		// NUT-190: a `requestId` makes both idempotent — through the glue, the ledger is the pane's file under the cache root.
		// Two instances of this pane (a reload) over ONE cache root and HERDR_PANE_ID: the second knows what the first delivered.
		const root = freshCache();
		const first = fakePi();
		extension(first.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/home/kx/dev/nyx", ...AGENT, cacheRoot: root });
		await first.tools.get("herdr_send")!.execute("r1", { to: "beta", text: "hola", requestId: "w1:p1:reload-1" });
		const second = fakePi();
		extension(second.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/home/kx/dev/nyx", ...AGENT, cacheRoot: root });
		const reloaded = await second.tools.get("herdr_send")!.execute("r2", { to: "beta", text: "hola", requestId: "w1:p1:reload-1" });
		expect(reloaded.details).toMatchObject({ delivery: "duplicate" });
		expect(fake.requests.filter((r) => r.method === "agent.prompt" && String(r.params.text).endsWith("] hola"))).toHaveLength(1);
		const again = await f.tools.get("herdr_send")!.execute("s2", { to: "beta", text: "para cuando", requestId: "w1:p1:report-1" });
		const typed = fake.requests.filter((r) => r.method === "agent.prompt").length;
		const dup = await f.tools.get("herdr_send")!.execute("s3", { to: "beta", text: "para cuando", requestId: "w1:p1:report-1" });
		expect(fake.requests.filter((r) => r.method === "agent.prompt").length).toBe(typed);
		expect(dup.details).toMatchObject({ delivery: "duplicate", deliveredAt: (again.details as { deliveredAt: string }).deliveredAt });
		expect((dup.content[0] as { text: string }).text).toMatch(/duplicate/);
		// A different id is a first delivery.
		expect((await f.tools.get("herdr_send")!.execute("s4", { to: "beta", text: "para cuando", requestId: "w1:p1:report-2" })).details).toMatchObject({ delivery: "delivered" });
		// D27: a blocked receiver is an error of the call — nothing typed, no job, no recipe.
		fake.setStatus("w2:p1", "blocked");
		const promptsBefore = fake.requests.filter((r) => r.method === "agent.prompt").length;
		await expect(f.tools.get("herdr_send")!.execute("s2", { to: "beta", text: "cuando puedas" })).rejects.toThrow(/^herdr-tools: herdr_send to "beta" — beta \(w2:p1, blocked\) — is blocked .*nothing typed \(D27/);
		expect(fake.requests.filter((r) => r.method === "agent.prompt").length).toBe(promptsBefore);
	});

	it("NUT-191: who may reach whom through the glue — a receiver whose record sits in another session's file is refused before anything is typed (the caller elsewhere), the same call reaches what this session launched, and `force: true` is rejected by pi as an unknown argument", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		// Another session's file (w2:p2 is the claude agent of the sample tree, so its session is live): it holds beta's record.
		const dir = join(cacheRootOf!, "herdr-tools", "launches");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "w2:p2.json"), JSON.stringify({ version: 1, records: [{ name: "beta", topology: "tab", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/home/kx/dev/nyx", createdAt: 1, status: "live" }], openings: [] }));
		// This session (w1:p1, cwd /tmp) is neither beta's launcher nor seated with it: refused, and herdr is asked nothing beyond its snapshot.
		const before = fake.requests.length;
		await expect(f.tools.get("herdr_send")!.execute("s1", { to: "beta", text: "hola" })).rejects.toThrow('herdr-tools: herdr_send to "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(fake.requests.slice(before).filter((r) => r.method !== "ping" && r.method !== "session.snapshot")).toEqual([]);
		// What this session launched is in its own file: reached by name, delivered — seated elsewhere, so it is the record that admits.
		const elsewhere = mkdtempSync(join(tmpdir(), "herdr-launched-"));
		CACHES.push(elsewhere);
		const launched = await f.tools.get("herdr_launch")!.execute("l1", { cwd: elsewhere });
		const name = (launched.details as { name: string }).name;
		expect(launchFileNames(cacheRootOf!)).toEqual([name]);
		const sent = await f.tools.get("herdr_send")!.execute("s2", { to: name, text: "a empezar" });
		expect(text(sent)).toMatch(new RegExp(`^Sent to ${name} \\(w1:p\\d+, idle\\): delivered — it processes it as a new turn\\.$`));
		expect(fake.requests.filter((r) => r.method === "agent.prompt").map((r) => r.params.target)).toEqual([name]);
		// `force` is not an argument of herdr_send: pi's own validator (the one that runs before execute) rejects it as unknown, and passes the real ones through.
		const send = f.tools.get("herdr_send")!;
		const tool: Tool = JSON.parse(JSON.stringify({ name: send.name, description: send.description, parameters: send.parameters }));
		const call = (args: ToolCall["arguments"]): ToolCall => ({ type: "toolCall", id: "c", name: "herdr_send", arguments: args });
		expect(() => validateToolArguments(tool, call({ to: "beta", text: "hola", force: true }))).toThrow(/force/);
		expect(validateToolArguments(tool, call({ to: "beta", text: "hola" }))).toEqual({ to: "beta", text: "hola" });
	});


	it("NUT-192: herdr_ask through the glue — a target of another session is refused before anything is typed (no wait, nothing asked of it beyond the snapshot), and `force: true` is rejected by pi as an unknown argument", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const dir = join(cacheRootOf!, "herdr-tools", "launches");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "w2:p2.json"), JSON.stringify({ version: 1, records: [{ name: "beta", topology: "tab", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/home/kx/dev/nyx", createdAt: 1, status: "live" }], openings: [] }));
		const before = fake.requests.length;
		await expect(f.tools.get("herdr_ask")!.execute("a1", { to: "beta", text: "¿hola?" })).rejects.toThrow('herdr-tools: herdr_ask to "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(fake.requests.slice(before).filter((r) => r.method !== "ping" && r.method !== "session.snapshot")).toEqual([]);
		const ask = f.tools.get("herdr_ask")!;
		const tool: Tool = JSON.parse(JSON.stringify({ name: ask.name, description: ask.description, parameters: ask.parameters }));
		const call = (args: ToolCall["arguments"]): ToolCall => ({ type: "toolCall", id: "c", name: "herdr_ask", arguments: args });
		expect(() => validateToolArguments(tool, call({ to: "beta", text: "¿hola?", force: true }))).toThrow(/force/);
		expect(validateToolArguments(tool, call({ to: "beta", text: "¿hola?" }))).toEqual({ to: "beta", text: "¿hola?" });
	});

	it("NUT-193: who may reach whom through the glue on herdr_keys and herdr_run — a pane this session opened is reached, another session's opening and a shell by hand are refused before anything is typed, `force: true` is rejected by pi as an unknown argument", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		// This session (w1:p1, cwd /tmp) opens a pane in the cache root's cwd: seated elsewhere, it is the opening's record that admits.
		const opened = await f.tools.get("herdr_open")!.execute("o1", { topology: "tab", cwd: cacheRootOf!, label: "build" });
		const paneId = (opened.details as { paneId: string }).paneId;
		expect(text(await f.tools.get("herdr_keys")!.execute("k1", { target: paneId, keys: ["enter"] }))).toBe(`Keys sent to ${paneId}: enter`);
		expect(text(await f.tools.get("herdr_run")!.execute("r1", { command: "ls", pane: paneId }))).toMatch(new RegExp(`^Ran in ${paneId}: ls `));
		expect(fake.requests.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
		// Another session over the same tree and the same cache root (w2:p2, the claude agent, elsewhere): refused by both, naming this session's pane; nothing typed.
		const other = fakePi();
		extension(other.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: "w2:p2", HERDR_WORKSPACE_ID: "w2" }, cwd: "/home/kx/dev/nyx", ...AGENT, cacheRoot: cacheRootOf });
		const before = fake.requests.length;
		await expect(other.tools.get("herdr_keys")!.execute("k2", { target: paneId, keys: ["enter"] })).rejects.toThrow(`herdr-tools: herdr_keys target "${paneId}" — NOT admitted — ${paneId} was launched by w1:p1; ask it to relay, or its orchestrator`);
		await expect(other.tools.get("herdr_run")!.execute("r2", { command: "ls", pane: paneId })).rejects.toThrow(`herdr-tools: herdr_run pane "${paneId}" — NOT admitted — ${paneId} was launched by w1:p1; ask it to relay, or its orchestrator`);
		// A shell typed by hand (the sample's w1:p2, in ~/dev/pi-herdr) from a session elsewhere: «launched by hand».
		await expect(other.tools.get("herdr_run")!.execute("r3", { command: "ls", pane: "w1:p2" })).rejects.toThrow('herdr-tools: herdr_run pane "w1:p2" — NOT admitted — w1:p2 was launched by hand; ask the user');
		expect(fake.requests.slice(before).filter((r) => r.method !== "ping" && r.method !== "session.snapshot")).toEqual([]);
		// A kept run pane is this session's by rule (1), in memory only: opened elsewhere than this cwd, reached by this instance, «by hand» to another (it is in no file).
		const kept = await f.tools.get("herdr_run")!.execute("r4", { command: "ls", cwd: cacheRootOf, keep: true });
		const keptPane = (kept.details as { paneId: string }).paneId;
		expect(text(await f.tools.get("herdr_keys")!.execute("k3", { target: keptPane, keys: ["enter"] }))).toBe(`Keys sent to ${keptPane}: enter`);
		await expect(other.tools.get("herdr_keys")!.execute("k4", { target: keptPane, keys: ["enter"] })).rejects.toThrow(`herdr-tools: herdr_keys target "${keptPane}" — NOT admitted — ${keptPane} was launched by hand; ask the user`);
		// `force` is not an argument of herdr_keys or herdr_run either: pi's own validator rejects it as unknown.
		for (const [name, args] of [["herdr_keys", { target: paneId, keys: ["enter"] }], ["herdr_run", { command: "ls", pane: paneId }]] as const) {
			const t = f.tools.get(name)!;
			const tool: Tool = JSON.parse(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }));
			const call = (a: ToolCall["arguments"]): ToolCall => ({ type: "toolCall", id: "c", name, arguments: a });
			expect(() => validateToolArguments(tool, call({ ...args, force: true }))).toThrow(/force/);
			expect(validateToolArguments(tool, call(args))).toEqual(args);
		}
	});

	it("NUT-194: who may reach whom through the glue on herdr_layout — another session's agent as `pane` or `targetPane` is refused before anything moves, the own pane moves into another workspace's tab as today, `force: true` is rejected by pi as an unknown argument", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		// This session is w1:p1 in its own cwd: w2's panes are in no file of its and seated elsewhere — refused, herdr asked nothing but its snapshot.
		fake.on("pane.move", (req) => ({ result: { type: "pane_move", move_result: { changed: true, previous_pane_id: req.params.pane_id, pane: { pane_id: req.params.pane_id, tab_id: "w2:t1", workspace_id: "w2" } } } }));
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/home/kx/dev/pi-herdr", ...AGENT, cacheRoot: cacheRootOf });
		const before = fake.requests.length;
		await expect(f.tools.get("herdr_layout")!.execute("l1", { action: "split", pane: "w2:p2" })).rejects.toThrow('herdr-tools: herdr_layout split pane "w2:p2" — NOT admitted — w2:p2 was launched by hand; ask the user');
		await expect(f.tools.get("herdr_layout")!.execute("l2", { action: "swap", pane: "w1:p1", targetPane: "beta" })).rejects.toThrow('herdr-tools: herdr_layout swap targetPane "beta" — NOT admitted — beta (w2:p1) was launched by hand; ask the user');
		expect(fake.requests.slice(before).filter((r) => r.method !== "ping" && r.method !== "session.snapshot")).toEqual([]);
		// The own pane (seated in this session's cwd, as pi's is) moves into a tab of another workspace: the tab is never asked.
		expect(text(await f.tools.get("herdr_layout")!.execute("l3", { action: "move", pane: "w1:p1", tab: "w2:t1" }))).toBe("pane w1:p1 moved to tab w2:t1");
		// `force` is not an argument of herdr_layout: pi's own validator rejects it as unknown.
		const t = f.tools.get("herdr_layout")!;
		const tool: Tool = JSON.parse(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }));
		const call = (a: ToolCall["arguments"]): ToolCall => ({ type: "toolCall", id: "c", name: "herdr_layout", arguments: a });
		expect(() => validateToolArguments(tool, call({ action: "focus", pane: "w1:p1", force: true }))).toThrow(/force/);
		expect(validateToolArguments(tool, call({ action: "focus", pane: "w1:p1" }))).toEqual({ action: "focus", pane: "w1:p1" });
	});

	it("inside herdr: nothing at start, no subscription ever; the read tools return the tree / the clean lines", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		expect(fake.requests).toEqual([]);
		const st = await f.tools.get("herdr_status")!.execute("c1", { lines: 1 });
		expect(st.content[0]?.type).toBe("text");
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		expect(st.content[0]?.text).toContain("● alpha pi w1:p1 working ~/dev/pi-herdr");
		const rd = await f.tools.get("herdr_read")!.execute("c2", { target: "alpha", lines: 2 });
		expect(rd.content[0]?.text).toBe("todo listo\n186 passed");
		expect(fake.requests.filter((r) => r.method === "agent.read").length).toBe(4); // 3 from status + 1 from read
		// Stateless (#65): no event feed to re-arm — nothing ever subscribes, and nothing is said.
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("herdr away mid-session is the tools' own error, and its return is the next call's: nothing to re-arm, nothing said", async () => {
		fake = await startFakeHerdr();
		let down = true;
		const real = socketTransport({ socketPath: fake.socketPath });
		const transport: Transport = { request: (method, params) => (down ? Promise.reject(new HerdrUnavailableError("socket unreachable — ENOENT")) : real.request(method, params)) };
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", transport, ...AGENT });
		await expect(f.tools.get("herdr_status")!.execute("c1", { lines: 0 })).rejects.toThrow(/^herdr-tools: no herdr \(socket unreachable — ENOENT\)/);
		down = false;
		const st = await f.tools.get("herdr_status")!.execute("c2", { lines: 0 });
		expect(st.content[0]?.text).toContain('workspace w1 "pi-herdr" (focused)');
		// A failing call subscribes nothing and says nothing; neither does one that works.
		await expect(f.tools.get("herdr_read")!.execute("c3", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost"/);
		const closed = await f.tools.get("herdr_close")!.execute("c4", { targets: ["ghost"] });
		expect(closed.content[0]?.text).toContain("ghost");
		expect(fake.requests.some((r) => r.method === "events.subscribe")).toBe(false);
		expect(f.sendMessage).not.toHaveBeenCalled();
	});

	it("tool errors travel as the §10 message (no wrapping, no stack)", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, ...AGENT });
		await expect(f.tools.get("herdr_read")!.execute("c1", { target: "ghost" })).rejects.toThrow(/^herdr-tools: herdr_read target "ghost" — does not exist; agents: alpha/);
	});
});

describe("extension glue: herdr_launch through the tool", () => {
	it("a tab of this session's workspace (the default, D28), the agent working, details carry the ids; herdr_status hints it; herdr_close closes it by name — its tab, never the workspace", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const tool = f.tools.get("herdr_launch")!;
		expect(tool.parameters.$id).toBe("HerdrLaunchParams");
		expect(tool.parameters.required).toBeUndefined();
		// The texts say the default (NUT-234): the description, and the schema's cwd and topology.
		expect(tool.description).toMatch(/Default: a tab — in this session's workspace, or in the workspace of the live agent whose linked worktree is the cwd — with label = agent name/);
		expect(JSON.stringify(tool.parameters.properties?.topology)).toMatch(/tab \(default; a new tab in this session's workspace — without a topology, rather in the workspace of the live agent whose linked worktree is the cwd, said \(the builder's\) in the result\)/);
		expect(JSON.stringify(tool.parameters.properties?.cwd)).toMatch(/in a linked worktree where a live agent \(its builder\) works, the new one opens a tab in that agent's workspace/);
		const result = await tool.execute("call-1", { task: "responde solo OK", cwd: "/tmp" });
		expect(text(result)).toMatch(/^Launched responde-solo in w1:p\d+ \(tab w1:t\d+ in workspace w1 · cwd \/tmp\)/);
		// #59 → NUT-179: /tmp is not a git repo, and without the key the real git runner is never asked: a plain launch, no note.
		expect(result.details).toEqual({ name: "responde-solo", paneId: expect.stringMatching(/^w1:p\d+$/), tabId: expect.stringMatching(/^w1:t\d+$/), workspaceId: "w1", cwd: "/tmp", blocked: false });
		expect(methods()).toContain("tab.create");
		expect(methods()).not.toContain("workspace.create");
		expect(methods()).toContain("agent.prompt");
		// Nothing waits and nothing follows it: no agent.wait, no subscription for it.
		expect(methods()).not.toContain("agent.wait");
		expect(methods()).not.toContain("events.subscribe");
		const status = await f.tools.get("herdr_status")!.execute("call-2", { scope: (result.details as { paneId: string }).paneId, lines: 0 });
		expect(text(status)).toContain("(launched by this session)");
		const closed = await f.tools.get("herdr_close")!.execute("call-3", { targets: [(result.details as { name: string }).name] });
		expect(text(closed)).toBe(`responde-solo closed (tab ${(result.details as { tabId: string }).tabId})`);
		expect(fake!.requests.filter((q) => q.method === "tab.close").map((q) => q.params)).toEqual([{ tab_id: (result.details as { tabId: string }).tabId }]);
		expect(methods()).not.toContain("workspace.close");
	});

	it("#92: a prompted launch arms the watcher — one handler, session_shutdown, which stops it and lets the launch file go (NUT-169): a close that lands after it is not written", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		const result = await f.tools.get("herdr_launch")!.execute("call-2", { task: "responde solo OK", cwd: "/tmp", topology: "workspace" });
		const name = (result.details as { name: string }).name;
		expect(text(result)).toMatch(/the watcher tells you as soon as it settles/);
		expect([...f.handlers.keys()]).toEqual(["session_shutdown"]);
		expect(launchFileNames(cacheRootOf!)).toEqual([name]);
		// pi has no unregister: the handler stays and its stop is idempotent (watcher.test.ts).
		await f.handlers.get("session_shutdown")!({ reason: "quit" }, undefined);
		// The dying instance's in-flight close: the topology closes, the record ends in memory — the file keeps what it had.
		const closed = await f.tools.get("herdr_close")!.execute("c3", { targets: [name] });
		expect(text(closed)).toMatch(/^\w[\w-]* closed \(workspace /);
		expect(launchFileNames(cacheRootOf!)).toEqual([name]);
	});

	it("#92: a launch without a task arms nothing", async () => {
		fake = await startFakeHerdr();
		const f = inHerdr(fake);
		await f.tools.get("herdr_launch")!.execute("call-1", { cwd: "/tmp" });
		expect([...f.handlers.keys()]).toEqual([]);
	});

	it("NUT-64: a launched agent moved with its pane to another workspace is followed by name — MOVED with the new pane, the launch file follows, herdr_status marks it there and herdr_close by name closes the pane it is in now", async () => {
		fake = await startFakeHerdr();
		const f = fakePi();
		const cacheRoot = freshCache();
		extension(f.pi, { env: { ...IN_HERDR, HERDR_SOCKET_PATH: fake.socketPath }, cwd: "/tmp", ...AGENT, cacheRoot, watchPollMs: 20 });
		const launched = await f.tools.get("herdr_launch")!.execute("call-1", { task: "responde solo OK", cwd: "/tmp" });
		const { name, paneId } = launched.details as { name: string; paneId: string };
		// The fake's agent is idle from its start: the settle is told at the first poll, with the pane it was launched in.
		await until(() => f.sent.length > 0);
		expect(f.sent[0]!.message.content.split("\n")[0]).toBe(`SETTLED idle ${name} ${paneId}`);
		const movedTo = fake.movePane(paneId, "w2");
		await until(() => f.sent.length > 1);
		expect(f.sent[1]).toMatchObject({ message: { customType: "herdr-tools", content: `MOVED ${name} ${paneId} ${movedTo}` }, options: { triggerTurn: true } });
		expect(JSON.parse(readFileSync(launchFile(cacheRoot), "utf8")).records[0]).toMatchObject({ name, paneId: movedTo, tabId: expect.stringMatching(/^w2:t\d+$/), workspaceId: "w2", topology: "pane", targetId: movedTo, previousPaneId: paneId, status: "live" });
		expect(text(await f.tools.get("herdr_status")!.execute("s1", { lines: 0 }))).toMatch(new RegExp(`^\\s*● ${name} pi ${movedTo} .*\\(launched by this session\\)$`, "m"));
		const closed = await f.tools.get("herdr_close")!.execute("c1", { targets: [name] });
		expect(text(closed)).toBe(`${name} closed (pane ${movedTo})`);
		expect(fake.requests.filter((r) => r.method === "pane.close").map((r) => r.params)).toEqual([{ pane_id: movedTo }]);
		expect(fake.snapshot().agents.some((a) => a.name === name)).toBe(false);
		expect(existsSync(launchFile(cacheRoot))).toBe(false);
	});
});
