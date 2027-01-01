/**
 * NUT-150: `herdr_close` closes one pane of a workspace opened by `herdr_open`. The panes this session creates
 * inside an opened workspace / tab — the one `herdr_open` leaves, and those of `herdr_layout split` — are recorded
 * with the opening (`{ paneId, origin }`), written to the launch file next to the launch records (one file, one
 * loader) and re-adopted at load; a pane herdr no longer has is dropped at load — the one case where dropping is
 * right. A cross-workspace move renumbers the pane and the record follows (NUT-146's defect, for openings).
 *
 * What herdr does with the emptied tab is the live server's (verified on herdr 0.9.5, the fake says the same):
 * a pane that is not the last of its tab closes alone; the last one takes the empty tab with it, and the only
 * tab's takes the workspace too.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import type { Git } from "../src/intents/worktree.ts";
import { closeTargets } from "../src/intents/close.ts";
import { layout, type LayoutArgs } from "../src/intents/layout.ts";
import { openPanel } from "../src/intents/open.ts";
import { LaunchRegistry } from "../src/session/launches.ts";
import { fileLaunchStore, launchFileFor } from "../src/session/launch-store.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { readoptOpenings } from "../src/session/readopt.ts";
import type { SessionSnapshot } from "../src/herdr-types.ts";
import { sampleSnapshot, startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
let cache: string;
beforeEach(() => {
	cache = mkdtempSync(join(tmpdir(), "herdr-close-pane-"));
});
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	rmSync(cache, { recursive: true, force: true });
});

const PANE = "w1:p2";
const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: PANE, HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
const NO_GIT: Git = { run: async () => ({ code: 1, stdout: "", stderr: "" }) };
const file = (): string => launchFileFor(cache, PANE)!;
const store = () => fileLaunchStore(file());
const written = (): { version: number; records: { name: string }[]; openings: { topology: string; targetId: string; panes: { paneId: string; origin: string }[] }[] } =>
	JSON.parse(readFileSync(file(), "utf8"));
const closes = (server: FakeHerdr): { method: string; id: string }[] =>
	server.requests.filter((r) => r.method === "pane.close" || r.method === "tab.close" || r.method === "workspace.close").map((r) => ({ method: r.method, id: String(r.params.pane_id ?? r.params.tab_id ?? r.params.workspace_id) }));

interface Rig {
	client: HerdrClient;
	env: Record<string, string | undefined>;
	owned: OwnedRegistry;
	launches: LaunchRegistry;
	open(args: Record<string, unknown>): Promise<{ topology: string; workspaceId: string; tabId: string; paneId: string }>;
	layout(args: LayoutArgs): Promise<string>;
	close(args: { targets?: string[]; force?: boolean }): Promise<string>;
}

function rig(server: FakeHerdr, env: Record<string, string | undefined> = {}): Rig {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	const client = createClient({ env: herdrEnv });
	// One store per session, shared by both registries — as index.ts wires them: one file, one loader.
	const st = store();
	const owned = new OwnedRegistry(st);
	const launches = new LaunchRegistry(st);
	return {
		client,
		env: herdrEnv,
		owned,
		launches,
		open: (args) => openPanel(client, args, { env: herdrEnv, cwd: "/tmp", owned }),
		// NUT-194: the admission's sources, as index.ts wires them — the session sits in ~/dev/pi-herdr (rule 2), its file under the cache root (rule 1).
		layout: (args: LayoutArgs) => layout(client, args, { env: herdrEnv, cwd: "/home/kx/dev/pi-herdr", cacheRoot: cache, owned, launches }).then((r) => r.text),
		close: (args) => closeTargets({ client, owned, launches, env: herdrEnv, git: NO_GIT }, args),
	};
}

/** The `pane.move` reply of a cross-workspace move (herdr 0.9.5, verified live): the pane AS IT IS NOW, the id it had before. */
/** A launch record of beta (w2:p1) in this session's file: the admission admits the pane by it (NUT-194). */
function launchedBeta(r: Rig, topology: "tab" | "pane" = "tab") {
	const rec = r.launches.add({ name: "beta", topology, cwd: "/tmp", createdAt: 1 });
	r.launches.markCreated(rec, { paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2" });
	return rec;
}

function moveResult(paneId: string, tabId: string, previous: string): Record<string, unknown> {
	return { type: "pane_move", move_result: { changed: true, previous_pane_id: previous, previous_tab_id: "w3:t1", pane: { pane_id: paneId, tab_id: tabId, workspace_id: tabId.split(":")[0] }, focused_pane_id: "w1:p1" } };
}

describe("NUT-150: one pane of an opened workspace", () => {
	it("herdr_open workspace → the pane it leaves is recorded with the opening; herdr_close by its pane_id closes the pane alone, without force, and the workspace stays", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "workspace", cwd: "/tmp", label: "scratch" });
		expect(opened).toMatchObject({ topology: "workspace", workspaceId: "w3", tabId: "w3:t1", paneId: "w3:p1" });
		expect(r.owned.findPane("w3:p1")).toMatchObject({ rec: { topology: "workspace", targetId: "w3" }, pane: { paneId: "w3:p1", origin: "open" } });
		// A second pane, so the first is not the tab's last: the tab and the workspace stay.
		await r.layout({ action: "split", pane: "w3:p1" });
		expect(await r.close({ targets: ["w3:p1"] })).toBe("w3:p1 closed (pane of workspace w3)");
		expect(closes(fake)).toEqual([{ method: "pane.close", id: "w3:p1" }]);
		expect(r.owned.findPane("w3:p1")).toBeUndefined();
		expect(r.owned.live().map((o) => o.panes)).toEqual([[{ paneId: "w3:p2", origin: "split" }]]);
		const snapshot = await r.client.snapshot();
		expect(snapshot.workspaces.map((w) => w.workspace_id)).toContain("w3");
		// The workspace closes as before when asked by id — whole, without force.
		expect(await r.close({ targets: ["w3"] })).toBe("w3 closed (workspace w3)");
		expect(r.owned.live()).toEqual([]);
	});

	it("the pane of a TAB opening closes alone by its pane_id too; by tab id the whole tab closes, as before", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const opened = await r.open({ topology: "tab", label: "build" });
		expect(opened).toMatchObject({ topology: "tab", tabId: "w1:t2", paneId: "w1:p3" });
		expect(r.owned.findPane("w1:p3")).toMatchObject({ pane: { paneId: "w1:p3", origin: "open" } });
		await r.layout({ action: "split", pane: "w1:p3" });
		expect(await r.close({ targets: ["w1:p3"] })).toBe("w1:p3 closed (pane of tab w1:t2)");
		expect(closes(fake)).toEqual([{ method: "pane.close", id: "w1:p3" }]);
		expect(await r.close({ targets: [opened.tabId] })).toBe("w1:t2 closed (tab w1:t2)");
		expect(closes(fake).slice(1)).toEqual([{ method: "tab.close", id: "w1:t2" }]);
	});

	it("the tab's last pane: herdr closes the emptied tab (the workspace too when it was the only tab) — the record ends with it and the line says so", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		expect(await r.close({ targets: ["w3:p1"] })).toBe("w3:p1 closed (pane of workspace w3) · workspace w3 closed (it was left empty)");
		expect(r.owned.live()).toEqual([]);
		expect((await r.client.snapshot()).workspaces.map((w) => w.workspace_id)).not.toContain("w3");
		expect(existsSync(file())).toBe(false);
		// A tab opening: the tab goes, the workspace (this session's own) stays.
		const tab = await r.open({ topology: "tab", label: "build" });
		expect(await r.close({ targets: [tab.paneId] })).toBe("w1:p3 closed (pane of tab w1:t2) · tab w1:t2 closed (it was left empty)");
		expect(r.owned.live()).toEqual([]);
		expect((await r.client.snapshot()).workspaces.map((w) => w.workspace_id)).toContain("w1");
	});

	it("a pane with a live agent: closing it by id refuses with the agent named; with force it closes", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.layout({ action: "split", pane: "w3:p1" });
		// Somebody started an agent in the pane the opening left.
		const snap = fake.snapshot();
		const alpha = sampleSnapshot().agents.find((a) => a.name === "alpha")!;
		fake.setSnapshot({ ...snap, panes: snap.panes.map((p) => (p.pane_id === "w3:p1" ? { ...p, agent: "pi", agent_status: "working" } : p)), agents: [...snap.agents, { ...alpha, name: "gamma", pane_id: "w3:p1", workspace_id: "w3", tab_id: "w3:t1" }] });
		expect(await r.close({ targets: ["w3:p1"] })).toBe("w3:p1 NOT closed — it is this session's (pane of workspace w3) but something lives in there: gamma (w3:p1, pi, working); use force:true to close it anyway");
		expect(closes(fake)).toEqual([]);
		expect(await r.close({ targets: ["w3:p1"], force: true })).toBe("w3:p1 closed (pane of workspace w3)");
		expect(r.owned.findPane("w3:p1")).toBeUndefined();
	});
});

describe("NUT-150: herdr_layout split records the new pane", () => {
	it("a split of a pane inside an opened workspace of this session → the new pane is recorded (origin split) and closes by id without force", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		expect(await r.layout({ action: "split", pane: "w3:p1", direction: "down" })).toBe("pane w3:p2 created below w3:p1 in tab w3:t1, without focus");
		expect(r.owned.findPane("w3:p2")).toMatchObject({ rec: { targetId: "w3" }, pane: { paneId: "w3:p2", origin: "split" } });
		expect(await r.close({ targets: ["w3:p2"] })).toBe("w3:p2 closed (pane of workspace w3)");
		expect(closes(fake)).toEqual([{ method: "pane.close", id: "w3:p2" }]);
	});

	it("a split outside any opening of this session (a launched agent's pane, a workspace opened by hand) records nothing: closing the new pane takes force, as today", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		// A launched agent's pane: admitted for this session (its record), though its split records nothing — the launch's workspace is the record's.
		launchedBeta(r);
		expect(await r.layout({ action: "split", pane: "w2:p1" })).toBe("pane w2:p3 created to the right of w2:p1 in tab w2:t1, without focus");
		expect(r.owned.findPane("w2:p3")).toBeUndefined();
		expect(await r.close({ targets: ["w2:p3"] })).toBe("w2:p3 NOT closed — this session did not create it (pane w2:p3) and something lives in there: a pane without an agent (a shell); use force:true to close it anyway");
	});

	it("a pane split by hand inside the opened workspace is not recorded either: only what this session created closes without force", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.client.splitPane({ targetPaneId: "w3:p1" });
		expect(r.owned.findPane("w3:p2")).toBeUndefined();
	});
});

describe("NUT-150: herdr_layout move updates the record (a cross-workspace move renumbers the pane)", () => {
	it("closing by the NEW pane id works without force; by the old one says it does not exist", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.layout({ action: "split", pane: "w3:p1" });
		// The fake says what the live server says: the pane as it is now (renumbered), the id it had before.
		fake.on("pane.move", () => {
			const pane = fake!.snapshot().panes.find((p) => p.pane_id === "w3:p1")!;
			pane.pane_id = "w2:p3";
			pane.tab_id = "w2:t2";
			pane.workspace_id = "w2";
			return { result: moveResult("w2:p3", "w2:t2", "w3:p1") };
		});
		expect(await r.layout({ action: "move", pane: "w3:p1", tab: "w2:t2" })).toBe("pane w2:p3 moved to tab w2:t2 (before w3:p1)");
		expect(r.owned.findPane("w3:p1")).toBeUndefined();
		expect(r.owned.findPane("w2:p3")).toMatchObject({ rec: { targetId: "w3" }, pane: { paneId: "w2:p3", origin: "open" } });
		expect(await r.close({ targets: ["w2:p3"] })).toBe("w2:p3 closed (pane of workspace w3)");
		expect(await r.close({ targets: ["w3:p1"] })).toMatch(/^w3:p1 does not exist — workspaces: /);
	});

	it("a reply that cannot be parsed (no pane id in it) leaves the record as it was and the line says so — nothing is guessed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.layout({ action: "split", pane: "w3:p1" });
		fake.on("pane.move", () => ({ result: { type: "pane_move", move_result: { changed: true, previous_pane_id: "w3:p1", pane: {} } } }));
		expect(await r.layout({ action: "move", pane: "w3:p1", tab: "w2:t2" })).toBe("pane ? moved to tab ? (before w3:p1) · this session's record kept under its former id (w3:p1): the answer did not carry the pane's new id");
		expect(r.owned.findPane("w3:p1")).toMatchObject({ pane: { paneId: "w3:p1", origin: "open" } });
	});

	it("a move of a pane this session did not record, or one that did not happen, touches no record", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t2", String(req.params.pane_id)) }));
		await r.layout({ action: "move", pane: "w1:p1", tab: "w1:t2" });
		fake.on("pane.move", () => ({ result: { type: "pane_move", move_result: { changed: false, reason: "same_tab", pane: { pane_id: "w3:p1" } } } }));
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.layout({ action: "move", pane: "w3:p1", tab: "w3:t1" });
		expect(r.owned.findPane("w3:p1")).toMatchObject({ pane: { paneId: "w3:p1", origin: "open" } });
	});
});

describe("NUT-214: a launched agent moved with herdr_layout is closed where it lives now", () => {
	/** The fake's idle `beta` (w2:p1) as a tab launch of this session — the record a watcher never corrects: launched idle, nothing polls it. */
	it("moved by hand (no watcher): herdr_close by name closes the pane the agent is in now, the record follows and ends — never «closed by hand?» for an agent the tree still shows", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const rec = launchedBeta(r);
		const now = fake.movePane("w2:p1", "w1");
		expect(await r.close({ targets: ["beta"] })).toBe(`beta closed (pane ${now})`);
		expect(closes(fake)).toEqual([{ method: "pane.close", id: now }]);
		expect(fake.snapshot().agents.some((a) => a.name === "beta")).toBe(false);
		expect(r.launches.find("beta")).toBeUndefined();
		expect(rec.status).toBe("closed");
	});

	it("an agent the tree no longer lists, its pane gone, is gone as before: one close of its recorded pane, answered not found — marked closed", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const rec = launchedBeta(r, "pane");
		fake.removePane("w2:p1");
		expect(await r.close({ targets: ["beta"] })).toBe("beta no longer exists in herdr (closed by hand?) — marked closed");
		expect(closes(fake)).toEqual([{ method: "pane.close", id: "w2:p1" }]);
		expect(rec.status).toBe("closed");
	});

	it("herdr_layout move updates the record from the reply: the pane it is in now is what gets closed, tab and workspace follow, and the close by name finds it at once", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		launchedBeta(r);
		let now = "";
		let tabId = "";
		fake.on("pane.move", (req) => {
			now = fake!.movePane(String(req.params.pane_id), "w1");
			tabId = fake!.snapshot().panes.find((p) => p.pane_id === now)!.tab_id;
			return { result: moveResult(now, tabId, "w2:p1") };
		});
		expect(await r.layout({ action: "move", pane: "beta", newTab: true })).toBe(`pane ${now} moved to new tab ${tabId} (workspace w1) (before w2:p1)`);
		expect(r.launches.find("beta")).toMatchObject({ topology: "pane", targetId: now, paneId: now, tabId, workspaceId: "w1" });
		expect(await r.close({ targets: ["beta"] })).toBe(`beta closed (pane ${now})`);
		expect(closes(fake)).toEqual([{ method: "pane.close", id: now }]);
	});

	it("a swap through this session touches no record — a swap never renumbers a pane — and the close by name still finds the agent", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const rec = launchedBeta(r);
		const before = { ...rec };
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w2:p1", target_pane_id: "w2:p2" } } }));
		expect(await r.layout({ action: "swap", pane: "beta", direction: "right" })).toBe("pane w2:p1 swapped with w2:p2");
		expect({ ...rec }).toEqual(before);
		expect(await r.close({ targets: ["beta"] })).toBe("beta closed (tab w2:t1)");
	});

	it("the record's pane still in the tree (its agent left, the pane reused by a shell; a new agent carries the name elsewhere) → no follow: what closes is what the record says", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const rec = launchedBeta(r);
		fake.removeAgent("w2:p1");
		await r.client.startAgent({ name: "beta", kind: "pi", paneId: "w1:p2", args: [], timeoutMs: 3000 });
		expect(await r.close({ targets: ["beta"] })).toBe("beta closed (tab w2:t1)");
		expect(closes(fake)).toEqual([{ method: "tab.close", id: "w2:t1" }]);
		expect(rec).toMatchObject({ topology: "tab", targetId: "w2:t1", paneId: "w2:p1", status: "closed" });
		expect(fake.snapshot().agents.some((a) => a.name === "beta" && a.pane_id === "w1:p2")).toBe(true);
	});
});

describe("NUT-150: the openings live in the launch file (one file, one loader) and survive a /reload", () => {
	it("`openings` next to `records`: a launch's save keeps the openings and an opening's save keeps the records; the file goes when both are empty", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		const launches = r.launches;
		const worker = launches.add({ name: "worker", topology: "tab", cwd: "/tmp", createdAt: 1 });
		expect(written()).toMatchObject({ version: 1, records: [{ name: "worker" }], openings: [] });
		await r.open({ topology: "workspace", cwd: "/tmp" });
		expect(written().openings).toEqual([expect.objectContaining({ kind: "opening", topology: "workspace", targetId: "w3", workspaceId: "w3", paneId: "w3:p1", status: "live", panes: [{ paneId: "w3:p1", origin: "open" }] })]);
		launches.markCreated(worker, { paneId: "w1:p4", tabId: "w1:t3", workspaceId: "w1" });
		expect(written().records[0]).toMatchObject({ name: "worker", targetId: "w1:t3" });
		expect(written().openings).toHaveLength(1);
		launches.markClosed(worker);
		expect(written().records).toEqual([]);
		expect(written().openings).toHaveLength(1);
		await r.close({ targets: ["w3"] });
		expect(existsSync(file())).toBe(false);
	});

	it("a file without `openings` (written before NUT-150) loads its records; a half-shaped opening is skipped like a half-shaped record", async () => {
		const { writeFileSync, mkdirSync } = await import("node:fs");
		mkdirSync(join(cache, "herdr-tools", "launches"), { recursive: true });
		writeFileSync(
			file(),
			JSON.stringify({
				version: 1,
				records: [{ name: "kept", topology: "tab", cwd: "/tmp", createdAt: 1, status: "live" }],
				openings: [
					{ kind: "opening", topology: "workspace", targetId: "w3", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: "/tmp", createdAt: 3, panes: [{ paneId: "w3:p1", origin: "open" }] },
					{ kind: "run", topology: "pane", targetId: "w1:p9", paneId: "w1:p9", tabId: "w1:t1", workspaceId: "w1", cwd: "/tmp", createdAt: 4 },
					{ kind: "opening", topology: "pane", targetId: "w1:p8", paneId: "w1:p8", tabId: "w1:t1", workspaceId: "w1", cwd: "/tmp", createdAt: 5, panes: [{ paneId: 7, origin: "open" }, { paneId: "w1:p8", origin: "other" }] },
					"junk",
				],
			}),
		);
		const launches = new LaunchRegistry(store());
		const owned = new OwnedRegistry(store());
		expect(launches.live().map((l) => l.name)).toEqual(["kept"]);
		expect(owned.live().map((o) => [o.kind, o.targetId, o.panes])).toEqual([
			["opening", "w3", [{ paneId: "w3:p1", origin: "open" }]],
			["opening", "w1:p8", []],
		]);
	});

	it("an opening that lands while the reload's snapshot is in flight is kept: only what the registry held before the await is judged (review-150)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.open({ topology: "tab", label: "gone-soon" });
		await r.client.closeTab("w1:t2");
		let release!: (snapshot: SessionSnapshot) => void;
		const pending = new Promise<SessionSnapshot>((resolve) => (release = resolve));
		const reloaded = new OwnedRegistry(store());
		const readopting = readoptOpenings(reloaded, { snapshot: () => pending });
		// Meanwhile an opening lands (herdr_open / split answered after the snapshot request went out).
		const late = reloaded.add({ kind: "opening", topology: "workspace", targetId: "w4", paneId: "w4:p1", tabId: "w4:t1", workspaceId: "w4", label: "", cwd: "/tmp", createdAt: 9, panes: [{ paneId: "w4:p1", origin: "open" }] });
		const stale = await r.client.snapshot();
		release(stale);
		await readopting;
		expect(reloaded.live().map((o) => o.targetId)).toEqual(["w3", "w4"]);
		expect(late.status).toBe("live");
		expect(reloaded.findPane("w4:p1")).toMatchObject({ pane: { origin: "open" } });
	});

	it("a move that empties the tab of a tab opening keeps the opening alive — the moved pane stays this session's; its later close ends the record without claiming the tab (review-150, round 2)", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "tab", label: "build" });
		// herdr's reply (verified live): the pane as it is now, and the tab it emptied and closed by itself.
		fake.on("pane.move", () => {
			const snap = fake!.snapshot();
			const pane = snap.panes.find((p) => p.pane_id === "w1:p3")!;
			pane.pane_id = "w2:p3";
			pane.tab_id = "w2:t2";
			pane.workspace_id = "w2";
			snap.tabs = snap.tabs.filter((t) => t.tab_id !== "w1:t2");
			const emptied = moveResult("w2:p3", "w2:t2", "w1:p3");
			emptied.move_result = { ...(emptied.move_result as object), closed_tab_id: "w1:t2" };
			return { result: emptied };
		});
		expect(await r.layout({ action: "move", pane: "w1:p3", tab: "w2:t2" })).toBe("pane w2:p3 moved to tab w2:t2 (before w1:p3) · tab w1:t2 closed (it was left empty)");
		expect(r.owned.find("w1:t2")).toMatchObject({ status: "live" });
		expect(r.owned.findPane("w2:p3")).toMatchObject({ rec: { targetId: "w1:t2" }, pane: { paneId: "w2:p3", origin: "open" } });
		// The tab was gone before this close: the record ends with its last pane, and nothing is claimed.
		expect(await r.close({ targets: ["w2:p3"] })).toBe("w2:p3 closed (pane of tab w1:t2)");
		expect(r.owned.live()).toEqual([]);
		expect(existsSync(file())).toBe(false);
	});

	it("after a reload the recorded panes are still closable by id without force; a pane id herdr no longer has is dropped at load, and so is an opening whose target is gone", async () => {
		fake = await startFakeHerdr();
		const r = rig(fake);
		await r.open({ topology: "workspace", cwd: "/tmp" });
		await r.layout({ action: "split", pane: "w3:p1" });
		await r.layout({ action: "split", pane: "w3:p1" });
		await r.open({ topology: "tab", label: "gone-soon" });
		// Meanwhile: the pane the opening left was closed by hand, and the tab opening too.
		fake.removePane("w3:p1");
		await r.client.closeTab("w1:t2");
		// The /reload: a new registry over the same file, re-adopted against what herdr has now.
		const again = new OwnedRegistry(store());
		await readoptOpenings(again, r.client);
		expect(again.live().map((o) => [o.targetId, o.panes])).toEqual([["w3", [{ paneId: "w3:p2", origin: "split" }, { paneId: "w3:p3", origin: "split" }]]]);
		expect(written().openings).toEqual([expect.objectContaining({ targetId: "w3", panes: [{ paneId: "w3:p2", origin: "split" }, { paneId: "w3:p3", origin: "split" }] })]);
		expect(await closeTargets({ client: r.client, owned: again, launches: new LaunchRegistry(), env: r.env, git: NO_GIT }, { targets: ["w3:p2"] })).toBe("w3:p2 closed (pane of workspace w3)");
		// A refused snapshot decides nothing: every opening stays as written.
		const third = new OwnedRegistry(store());
		await readoptOpenings(third, { snapshot: async () => { throw new Error("socket closed"); } });
		expect(third.live().map((o) => o.panes.map((p) => p.paneId))).toEqual([["w3:p3"]]);
	});
});
