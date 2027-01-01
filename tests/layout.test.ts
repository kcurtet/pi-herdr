import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { layout, type LayoutDeps } from "../src/intents/layout.ts";
import { LAUNCHES_DIR } from "../src/session/launch-store.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
const caches: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const dir of caches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const IN_HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p2", HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
/** The session w1:p2 sits in ~/dev/pi-herdr, the cwd of the sample's w1 panes: the admission's rule 2 admits them (NUT-194). */
const SEATED = { cwd: "/home/kx/dev/pi-herdr" };

/** A cache root whose file holds beta's (w2:p1) launch record: what the cwd rule does not admit, the file does (NUT-194). */
function launchedBeta(): Pick<LayoutDeps, "cacheRoot"> {
	const cacheRoot = mkdtempSync(join(tmpdir(), "herdr-layout-"));
	caches.push(cacheRoot);
	mkdirSync(join(cacheRoot, LAUNCHES_DIR), { recursive: true });
	writeFileSync(
		join(cacheRoot, LAUNCHES_DIR, "w1:p2.json"),
		JSON.stringify({ version: 1, records: [{ name: "beta", topology: "tab", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/home/kx/dev/nyx", createdAt: 1, status: "live" }], openings: [] }),
	);
	return { cacheRoot };
}

function rig(
	server: FakeHerdr,
	env: Record<string, string | undefined> = {},
	sources: Pick<LayoutDeps, "cacheRoot"> = {},
): { client: HerdrClient; env: Record<string, string | undefined>; deps: LayoutDeps } {
	const herdrEnv = { ...IN_HERDR, ...env, HERDR_SOCKET_PATH: server.socketPath };
	return { client: createClient({ env: herdrEnv }), env: herdrEnv, deps: { env: herdrEnv, ...SEATED, ...sources } };
}

/** The layout commands the fake received (ping and snapshots excluded): one action = one command. */
function commands(server: FakeHerdr): { method: string; params: unknown }[] {
	return server.requests.filter((r) => r.method !== "ping" && r.method !== "session.snapshot").map((r) => ({ method: r.method, params: r.params }));
}

/** Every method the fake received, ping excepted: the snapshots a name reads included. */
function methods(server: FakeHerdr): string[] {
	return server.requests.map((r) => r.method).filter((m) => m !== "ping");
}

/** The pane a `pane.move` answers with (herdr 0.9.5, verified live): `pane_move.move_result`. */
function moveResult(paneId: string, tabId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		type: "pane_move",
		move_result: {
			changed: true,
			previous_pane_id: paneId,
			previous_tab_id: "w1:t1",
			previous_workspace_id: "w1",
			pane: { pane_id: paneId, tab_id: tabId, workspace_id: tabId.split(":")[0] },
			focused_pane_id: "w1:p1",
			...extra,
		},
	};
}

describe("herdr_layout move (#57 a, b, c, f)", () => {
	it("pane id + tab id → one pane.move (split right by default, no focus) and one line with the pane in that tab", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t2") }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2" }, deps);
		expect(out.text).toBe("pane w1:p2 moved to tab w1:t2");
		expect(commands(fake)).toEqual([
			{ method: "pane.move", params: { pane_id: "w1:p2", destination: { type: "tab", tab_id: "w1:t2", split: "right" }, focus: false } },
		]);
	});
	it("agent name where a pane is expected → resolves to that agent's pane from the snapshot (#57 b)", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t2") }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "alpha", tab: "w1:t2" }, deps);
		expect(out.text).toBe("pane w1:p1 moved to tab w1:t2");
		expect(commands(fake)).toEqual([
			{ method: "pane.move", params: { pane_id: "w1:p1", destination: { type: "tab", tab_id: "w1:t2", split: "right" }, focus: false } },
		]);
	});

	it("tab + targetPane + direction + ratio → the destination says beside which pane, on which side, how big", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ result: moveResult("w1:p2", "w1:t2") }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2", targetPane: "w1:p1", direction: "down", ratio: 0.3 }, deps);
		expect(out.text).toBe("pane w1:p2 moved to tab w1:t2 below w1:p1 (0.3)");
		expect(commands(fake)).toEqual([
			{
				method: "pane.move",
				params: { pane_id: "w1:p2", destination: { type: "tab", tab_id: "w1:t2", split: "down", target_pane_id: "w1:p1", ratio: 0.3 }, focus: false },
			},
		]);
	});

	it("targetPane as an agent name (R-A) → resolved through the same snapshot; the destination and the line carry the id", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ result: moveResult("w1:p2", "w2:t1") }));
		const { client, deps } = rig(fake, {}, launchedBeta());
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w2:t1", targetPane: "beta", direction: "down" }, deps);
		expect(out.text).toBe("pane w1:p2 moved to tab w2:t1 below w2:p1");
		expect(methods(fake)).toEqual(["session.snapshot", "pane.move"]);
		expect(commands(fake)).toEqual([
			{ method: "pane.move", params: { pane_id: "w1:p2", destination: { type: "tab", tab_id: "w2:t1", split: "down", target_pane_id: "w2:p1" }, focus: false } },
		]);
	});

	it("one layout command per action: a pane id reads the snapshot once for the admission (NUT-194) and then exactly that command", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t2") }));
		const { client, deps } = rig(fake);
		await layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2" }, deps);
		expect(methods(fake)).toEqual(["session.snapshot", "pane.move"]);
	});

	it("one herdr command per action: an agent name reads the snapshot first and then exactly that command", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t2") }));
		const { client, deps } = rig(fake);
		await layout(client, { action: "move", pane: "alpha", tab: "w1:t2" }, deps);
		expect(methods(fake)).toEqual(["session.snapshot", "pane.move"]);
	});

	it("the line names the pane as it is now (a cross-workspace move renumbers it), what it was, and what herdr closed", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({
			result: moveResult("w2:p3", "w2:t2", { previous_pane_id: "w1:p2", closed_tab_id: "w1:t1" }),
		}));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w2:t2" }, deps);
		expect(out.text).toBe("pane w2:p3 moved to tab w2:t2 (before w1:p2) · tab w1:t1 closed (it was left empty)");
	});

	it("closed_workspace_id → the line also says the workspace that was left empty and closed", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ result: moveResult("w2:p3", "w2:t2", { previous_pane_id: "w1:p2", closed_tab_id: "w1:t1", closed_workspace_id: "w1" }) }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w2:t2" }, deps);
		expect(out.text).toBe("pane w2:p3 moved to tab w2:t2 (before w1:p2) · tab w1:t1 closed (it was left empty) · workspace w1 closed (it was left empty)");
	});
});

describe("herdr_layout errors", () => {
	it("tab id where a pane is expected → the server's reason plus the valid panes and agents (#57 c)", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ error: { code: "pane_not_found", message: `source pane ${req.params.pane_id} not found` } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:t1", tab: "w1:t2" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: pane_not_found — pane w1:t1: source pane w1:t1 not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
		expect(commands(fake).map((c) => c.method)).toEqual(["pane.move"]);
	});

	it("herdr 0.9.5 answers `source pane not found` without the id: the line prefixes the pane id that was sent", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ error: { code: "pane_not_found", message: "source pane not found" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w9:p9", tab: "w1:t2" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: pane_not_found — pane w9:p9: source pane not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
	});

	it("herdr 0.9.5 answers `source pane not found` without the id: the line prefixes the pane id the name resolved to", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ error: { code: "pane_not_found", message: "source pane not found" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "alpha", tab: "w1:t2" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: pane_not_found — pane w1:p1: source pane not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
	});

	it("a missing targetPane (herdr 0.9.5: `target_pane_not_found`, naming the target) → the line prefixes the target that was sent, never the source", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({ error: { code: "target_pane_not_found", message: `target pane ${(req.params.destination as { target_pane_id: string }).target_pane_id} not found` } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t1", targetPane: "w1:p9" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: target_pane_not_found — pane w1:p9: target pane w1:p9 not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
		expect(commands(fake).map((c) => c.method)).toEqual(["pane.move"]);
	});

	it("a targetPane that was an agent name → the line carries the name as sent when no agent has it", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ error: { code: "target_pane_not_found", message: "target pane nobody not found" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t1", targetPane: "nobody" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: target_pane_not_found — pane nobody: target pane nobody not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
	});

	it("a missing source keeps naming the source even when a targetPane was given too", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ error: { code: "pane_not_found", message: "source pane not found" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w9:p9", tab: "w1:t1", targetPane: "w1:p1" }, deps)).rejects.toThrow(
			/^herdr-tools: herdr_layout — pane\.move: pane_not_found — pane w9:p9: source pane not found; valid panes: /,
		);
	});

	it("a workspace id where a tab is expected → the server's reason plus the valid tabs", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", (req) => ({
			error: { code: "tab_not_found", message: `tab ${(req.params.destination as { tab_id: string }).tab_id} not found` },
		}));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w2" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.move: tab_not_found — tab w2: tab w2 not found; valid tabs: w1:t1 \"1\", w2:t1 \"nyx\"",
		);
		expect(commands(fake).map((c) => c.method)).toEqual(["pane.move"]);
	});

	it("a pane id where a tab is expected → the server's reason plus the valid tabs", async () => {
		fake = await startFakeHerdr();
		fake.on("tab.rename", (req) => ({ error: { code: "tab_not_found", message: `tab ${req.params.tab_id} not found` } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "rename", tab: "w1:p1", label: "x" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — tab.rename: tab_not_found — tab w1:p1: tab w1:p1 not found; valid tabs: w1:t1 \"1\", w2:t1 \"nyx\"",
		);
		expect(commands(fake).map((c) => c.method)).toEqual(["tab.rename"]);
	});

	it("an unknown workspace → the server's reason plus the valid workspaces", async () => {
		fake = await startFakeHerdr();
		fake.on("workspace.focus", (req) => ({ error: { code: "workspace_not_found", message: `workspace ${req.params.workspace_id} not found` } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "focus", workspace: "w9" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — workspace.focus: workspace_not_found — workspace w9: workspace w9 not found; valid workspaces: w1 \"pi-herdr\", w2 \"nyx\"",
		);
		expect(commands(fake).map((c) => c.method)).toEqual(["workspace.focus"]);
	});

	it("an unknown agent name goes to the server as the pane and comes back enriched too", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.zoom", (req) => ({ error: { code: "pane_not_found", message: "pane not found" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "zoom", pane: "nobody" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout — pane.zoom: pane_not_found — pane nobody: pane not found; valid panes: w1:p1, w1:p2, w2:p1, w2:p2; agents: alpha (w1:p1), beta (w2:p1), w2:p2 (w2:p2)",
		);
	});

	it("other server errors pass through untouched", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ error: { code: "agent_busy", message: "the pane's agent cannot move now" } }));
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2" }, deps)).rejects.toThrow("herdr-tools: herdr pane.move: agent_busy — the pane's agent cannot move now");
	});

	it("a snapshot that fails while enriching a *_not_found keeps the server's reason: the bare error comes back, never masked by a second failure", async () => {
		fake = await startFakeHerdr();
		fake.on("tab.rename", () => ({ error: { code: "tab_not_found", message: "tab not found" } }));
		fake.failOnce("session.snapshot", { code: "internal_error", message: "boom" });
		// A tab is never asked (NUT-194): the snapshot comes only with the enrichment.
		const { client, deps } = rig(fake);
		const err = await layout(client, { action: "rename", tab: "w9:t9", label: "x" }, deps).then(
			() => undefined,
			(e: Error) => e,
		);
		expect(err?.message).toBe("herdr-tools: herdr tab.rename: tab_not_found — tab not found");
		expect(methods(fake)).toEqual(["tab.rename", "session.snapshot"]);
	});

	it("outside herdr → sin herdr, before any command", async () => {
		fake = await startFakeHerdr();
		const { client } = rig(fake, { HERDR_ENV: undefined });
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2" }, { env: {} })).rejects.toThrow("herdr-tools: no herdr (HERDR_ENV absent)");
		expect(fake.requests).toEqual([]);
	});

	it("an unknown action is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "close", pane: "w1:p2" }, deps)).rejects.toThrow("herdr-tools: herdr_layout action — unknown: close; valid: move, swap, resize, zoom, split, rename, focus");
		expect(commands(fake)).toEqual([]);
	});

	it("a move without destination is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — the destination is missing: tab (tab id) or newTab: true");
		expect(commands(fake)).toEqual([]);
	});

	it("a move without pane is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", tab: "w1:t2" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — the pane is missing (pane id or agent name)");
		expect(commands(fake)).toEqual([]);
	});

	it("a move with a bad direction is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2", direction: "left" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — direction \"left\" is not valid (right|down)");
		expect(commands(fake)).toEqual([]);
	});

	it("a move with a bad ratio is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2", ratio: 1.5 }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — ratio 1.5 outside (0, 1)");
		expect(commands(fake)).toEqual([]);
	});

	it("move with newTab refuses the parameters of the tab form (tab, targetPane, direction, ratio), naming each — newTab no longer wins silently", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", newTab: true, tab: "w1:t2", targetPane: "w1:p1", direction: "down", ratio: 0.3 }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout move — with newTab neither tab, targetPane, direction nor ratio",
		);
		await expect(layout(client, { action: "move", pane: "w1:p2", newTab: true, tab: "w1:t2" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — with newTab tab is not valid");
		// Refused before anything is sent: not even the snapshot a name would take.
		await expect(layout(client, { action: "move", pane: "alpha", newTab: true, direction: "left" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — with newTab direction");
		expect(methods(fake)).toEqual([]);
	});

	it("move to a tab refuses the parameters of the newTab form (workspace, label)", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2", workspace: "w2", label: "x" }, deps)).rejects.toThrow(
			"herdr-tools: herdr_layout move — with tab neither workspace nor label",
		);
		await expect(layout(client, { action: "move", pane: "w1:p2", tab: "w1:t2", label: "x" }, deps)).rejects.toThrow("herdr-tools: herdr_layout move — with tab label");
		expect(methods(fake)).toEqual([]);
	});
});

describe("herdr_layout move to a new tab (#57 f)", () => {
	it("newTab + workspace → pane.move new_tab in that workspace; the line names the created tab", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({
			result: moveResult("w2:p3", "w2:t2", {
				previous_pane_id: "w1:p2",
				created_tab: { tab_id: "w2:t2", workspace_id: "w2", label: "review" },
				closed_tab_id: "w1:t1",
			}),
		}));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", newTab: true, workspace: "w2", label: "review" }, deps);
		expect(out.text).toBe("pane w2:p3 moved to new tab w2:t2 \"review\" (workspace w2) (before w1:p2) · tab w1:t1 closed (it was left empty)");
		expect(commands(fake)).toEqual([
			{ method: "pane.move", params: { pane_id: "w1:p2", destination: { type: "new_tab", workspace_id: "w2", label: "review" }, focus: false } },
		]);
	});

	it("newTab without workspace → the pane's own workspace (herdr's default): no workspace_id sent", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ result: moveResult("w1:p2", "w1:t2", { created_tab: { tab_id: "w1:t2", workspace_id: "w1", label: "2" } }) }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", newTab: true }, deps);
		expect(out.text).toBe("pane w1:p2 moved to new tab w1:t2 \"2\" (workspace w1)");
		expect(commands(fake)).toEqual([{ method: "pane.move", params: { pane_id: "w1:p2", destination: { type: "new_tab" }, focus: false } }]);
	});

	it("changed:false → the line says so with herdr's reason", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.move", () => ({ result: moveResult("w1:p2", "w1:t1", { changed: false, reason: "zoomed_tab" }) }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "move", pane: "w1:p2", tab: "w1:t1" }, deps);
		expect(out.text).toBe("pane w1:p2 not moved (zoomed_tab)");
	});
});

describe("herdr_layout zoom (#57 d, e)", () => {
	const zoom = (changed: boolean, zoomed: boolean, reason?: string) => ({
		result: { type: "pane_zoom", zoom: { changed, zoom_changed: changed, zoomed, pane_id: "w1:p1", focused_pane_id: "w1:p1", focus_changed: changed, reason: reason ?? null } },
	});

	it("toggle → pane.zoom {mode: toggle}; the line says on or off", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.zoom", () => zoom(true, true));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "zoom", pane: "w1:p1" }, deps);
		expect(out.text).toBe("pane w1:p1 zoom on · focus on the pane");
		expect(commands(fake)).toEqual([{ method: "pane.zoom", params: { pane_id: "w1:p1", mode: "toggle" } }]);
	});

	it("toggle on a zoomed pane → zoom off; the line says off (#57 d)", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.zoom", () => ({
			result: { type: "pane_zoom", zoom: { changed: true, zoom_changed: true, zoomed: false, pane_id: "w1:p1", focused_pane_id: "w1:p1", focus_changed: false, reason: null } },
		}));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "zoom", pane: "w1:p1" }, deps)).text).toBe("pane w1:p1 zoom off");
		expect(commands(fake)).toEqual([{ method: "pane.zoom", params: { pane_id: "w1:p1", mode: "toggle" } }]);
	});

	it("mode on|off → pane.zoom with that mode; the pane by id or agent name", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.zoom", (req) => zoom(false, false, req.params.mode === "on" ? "single_pane" : "already_unzoomed"));
		const { client, deps } = rig(fake);
		await layout(client, { action: "zoom", pane: "alpha", mode: "on" }, deps);
		await layout(client, { action: "zoom", pane: "w1:p1", mode: "off" }, deps);
		expect(commands(fake).map((c) => c.params)).toEqual([
			{ pane_id: "w1:p1", mode: "on" },
			{ pane_id: "w1:p1", mode: "off" },
		]);
	});

	it("unchanged → the line says so with herdr's reason", async () => {
		fake = await startFakeHerdr();
		// single_pane / already_* are the reasons herdr documents for an unchanged answer; herdr 0.9.5 was not seen producing them live.
		fake.on("pane.zoom", (req) => zoom(false, false, req.params.mode === "on" ? "single_pane" : "already_unzoomed"));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "zoom", pane: "w1:p1", mode: "on" }, deps)).text).toBe("pane w1:p1 was already without zoom (single_pane)");
		expect((await layout(client, { action: "zoom", pane: "w1:p1", mode: "off" }, deps)).text).toBe("pane w1:p1 was already without zoom (already_unzoomed)");
	});

	it("mode outside on|off|toggle is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "zoom", pane: "w1:p1", mode: "max" }, deps)).rejects.toThrow('herdr-tools: herdr_layout zoom — mode "max" is not valid (on|off|toggle)');
		expect(commands(fake)).toEqual([]);
	});
});

describe("herdr_layout on a blocked agent (#57 e)", () => {
	it("every action on the pane of a blocked agent works: its one layout command, the ordinary line, never a close, a stop or an interrupt", async () => {
		fake = await startFakeHerdr();
		fake.setStatus("w1:p1", "blocked");
		fake.on("pane.move", (req) => ({ result: moveResult(String(req.params.pane_id), "w1:t1") }));
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w1:p1", target_pane_id: "w1:p2" } } }));
		fake.on("pane.resize", () => ({ result: { type: "pane_resize", resize: { changed: true, pane_id: "w1:p1" } } }));
		fake.on("pane.zoom", () => ({ result: { type: "pane_zoom", zoom: { changed: true, zoom_changed: true, zoomed: true, pane_id: "w1:p1", focused_pane_id: "w1:p1", focus_changed: true, reason: null } } }));
		fake.on("pane.split", () => ({ result: { type: "pane_info", pane: { pane_id: "w1:p3", tab_id: "w1:t1", workspace_id: "w1" } } }));
		fake.on("pane.rename", (req) => ({ result: { type: "pane_info", pane: { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", label: req.params.label } } }));
		fake.on("pane.focus", () => ({ result: { type: "pane_info", pane: { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", focused: true } } }));
		const { client, deps } = rig(fake);
		const lines: string[] = [];
		lines.push((await layout(client, { action: "move", pane: "alpha", tab: "w1:t1" }, deps)).text);
		lines.push((await layout(client, { action: "swap", pane: "w1:p1", direction: "right" }, deps)).text);
		lines.push((await layout(client, { action: "resize", pane: "w1:p1", direction: "down", amount: 0.1 }, deps)).text);
		lines.push((await layout(client, { action: "zoom", pane: "alpha" }, deps)).text);
		lines.push((await layout(client, { action: "split", pane: "w1:p1" }, deps)).text);
		lines.push((await layout(client, { action: "rename", pane: "w1:p1", label: "review" }, deps)).text);
		lines.push((await layout(client, { action: "focus", pane: "alpha" }, deps)).text);
		expect(lines).toEqual([
			"pane w1:p1 moved to tab w1:t1",
			"pane w1:p1 swapped with w1:p2",
			"pane w1:p1 resized down (0.1)",
			"pane w1:p1 zoom on · focus on the pane",
			"pane w1:p3 created to the right of w1:p1 in tab w1:t1, without focus",
			'pane w1:p1 renamed "review"',
			"focus on pane w1:p1",
		]);
		// The status never entered the decision: one layout command per action and nothing else — no close, no stop, no keys.
		expect(commands(fake)).toEqual([
			{ method: "pane.move", params: { pane_id: "w1:p1", destination: { type: "tab", tab_id: "w1:t1", split: "right" }, focus: false } },
			{ method: "pane.swap", params: { pane_id: "w1:p1", direction: "right" } },
			{ method: "pane.resize", params: { pane_id: "w1:p1", direction: "down", amount: 0.1 } },
			{ method: "pane.zoom", params: { pane_id: "w1:p1", mode: "toggle" } },
			{ method: "pane.split", params: { direction: "right", target_pane_id: "w1:p1", focus: false } },
			{ method: "pane.rename", params: { pane_id: "w1:p1", label: "review" } },
			{ method: "pane.focus", params: { pane_id: "w1:p1" } },
		]);
	});
});

describe("herdr_layout swap, resize, split", () => {
	it("swap pane + direction → pane.swap; the line names the other pane", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w1:p1", target_pane_id: "w1:p2", focused_pane_id: "w1:p1" } } }));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "swap", pane: "w1:p1", direction: "right" }, deps);
		expect(out.text).toBe("pane w1:p1 swapped with w1:p2");
		expect(commands(fake)).toEqual([{ method: "pane.swap", params: { pane_id: "w1:p1", direction: "right" } }]);
	});

	it("swap pane + targetPane → the explicit pair (source_pane_id, target_pane_id), each by id or agent name (R-A)", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w1:p1", target_pane_id: "w2:p1", focused_pane_id: "w1:p1" } } }));
		const { client, deps } = rig(fake, {}, launchedBeta());
		const out = await layout(client, { action: "swap", pane: "alpha", targetPane: "beta" }, deps);
		expect(out.text).toBe("pane w1:p1 swapped with w2:p1");
		// One snapshot for both names, then exactly one layout command.
		expect(methods(fake)).toEqual(["session.snapshot", "pane.swap"]);
		expect(commands(fake)).toEqual([{ method: "pane.swap", params: { source_pane_id: "w1:p1", target_pane_id: "w2:p1" } }]);
	});

	it("swap pane by agent name + targetPane by id → the pair (source resolved, target as given), one snapshot then exactly one command", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w1:p1", target_pane_id: "w2:p1", focused_pane_id: "w1:p1" } } }));
		const { client, deps } = rig(fake);
		const { client: c, deps: d } = rig(fake, {}, launchedBeta());
		const out = await layout(c, { action: "swap", pane: "alpha", targetPane: "w2:p1" }, d);
		expect(out.text).toBe("pane w1:p1 swapped with w2:p1");
		expect(methods(fake)).toEqual(["session.snapshot", "pane.swap"]);
		expect(commands(fake)).toEqual([{ method: "pane.swap", params: { source_pane_id: "w1:p1", target_pane_id: "w2:p1" } }]);
	});

	it("swap answered changed:true without target_pane_id → the line says so with ? (herdr names no counterpart)", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: true, source_pane_id: "w1:p1", focused_pane_id: "w1:p1" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "swap", pane: "w1:p1", direction: "right" }, deps)).text).toBe("pane w1:p1 swapped with ?");
	});

	it("swap answered changed:false → the line says why (herdr's reason), no error", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.swap", () => ({ result: { type: "pane_swap", swap: { changed: false, source_pane_id: "w1:p1", focused_pane_id: "w1:p1", reason: "no_neighbor" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "swap", pane: "w1:p1", direction: "up" }, deps)).text).toBe("pane w1:p1 not swapped (no_neighbor)");
	});

	it("swap without direction or targetPane is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "swap", pane: "w1:p1" }, deps)).rejects.toThrow("herdr-tools: herdr_layout swap — direction (left|right|up|down) or targetPane is missing");
		expect(commands(fake)).toEqual([]);
	});

	it("swap with direction and targetPane at once is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "swap", pane: "w1:p1", direction: "up", targetPane: "w1:p2" }, deps)).rejects.toThrow("herdr-tools: herdr_layout swap — direction and targetPane at once: one of the two");
		expect(commands(fake)).toEqual([]);
	});

	it("resize pane + direction (+ amount) → pane.resize; the line says the direction and the amount", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.resize", () => ({ result: { type: "pane_resize", resize: { changed: true, pane_id: "w1:p1", focused_pane_id: "w1:p1" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "resize", pane: "w1:p1", direction: "right", amount: 0.1 }, deps)).text).toBe("pane w1:p1 resized right (0.1)");
		expect(commands(fake)).toEqual([{ method: "pane.resize", params: { pane_id: "w1:p1", direction: "right", amount: 0.1 } }]);
	});

	it("resize answered unchanged → the line says so with herdr's reason", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.resize", () => ({ result: { type: "pane_resize", resize: { changed: false, pane_id: "w1:p1", focused_pane_id: "w1:p1", reason: "unchanged" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "resize", pane: "w1:p1", direction: "left" }, deps)).text).toBe("pane w1:p1 unchanged (unchanged)");
		expect(commands(fake)).toEqual([{ method: "pane.resize", params: { pane_id: "w1:p1", direction: "left" } }]);
	});

	it("resize without direction is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "resize", pane: "w1:p1" }, deps)).rejects.toThrow("herdr-tools: herdr_layout resize — direction is missing (left|right|up|down)");
		expect(commands(fake)).toEqual([]);
	});

	it("resize with an empty direction is refused like a missing one", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "resize", pane: "w1:p1", direction: "" }, deps)).rejects.toThrow("herdr-tools: herdr_layout resize — direction is missing (left|right|up|down)");
		expect(commands(fake)).toEqual([]);
	});

	it("resize with a bad direction is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "resize", pane: "w1:p1", direction: "sideways" }, deps)).rejects.toThrow('herdr-tools: herdr_layout resize — direction "sideways" is not valid (left|right|up|down)');
		expect(commands(fake)).toEqual([]);
	});

	it("split pane (+ direction, ratio, cwd) → pane.split without focus; the line names the new pane", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.split", (req) => ({
			result: { type: "pane_info", pane: { pane_id: "w1:p3", tab_id: "w1:t1", workspace_id: "w1", cwd: req.params.cwd ?? "/home/kx/dev/pi-herdr" } },
		}));
		const { client, deps } = rig(fake);
		const out = await layout(client, { action: "split", pane: "alpha", direction: "down", ratio: 0.25 }, deps);
		expect(out.text).toBe("pane w1:p3 created below w1:p1 (0.25) in tab w1:t1, without focus");
		expect(commands(fake)).toEqual([{ method: "pane.split", params: { direction: "down", target_pane_id: "w1:p1", ratio: 0.25, focus: false } }]);
	});
});

describe("herdr_layout rename and focus (pane, tab or workspace)", () => {
	const info = { pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", terminal_id: "term_1", focused: false, agent_status: "working" };

	it("rename pane → pane.rename; the line names the new label", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.rename", (req) => ({ result: { type: "pane_info", pane: { ...info, label: req.params.label } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "rename", pane: "w1:p1", label: "review" }, deps)).text).toBe('pane w1:p1 renamed "review"');
		expect(commands(fake)).toEqual([{ method: "pane.rename", params: { pane_id: "w1:p1", label: "review" } }]);
	});

	it("rename tab → tab.rename; the line names the new label", async () => {
		fake = await startFakeHerdr();
		fake.on("tab.rename", (req) => ({ result: { type: "tab_info", tab: { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: req.params.label, focused: false, pane_count: 2, agent_status: "working" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "rename", tab: "w1:t1", label: "build" }, deps)).text).toBe('tab w1:t1 renamed "build"');
		expect(commands(fake)).toEqual([{ method: "tab.rename", params: { tab_id: "w1:t1", label: "build" } }]);
	});

	it("rename workspace → workspace.rename; the line names the new label", async () => {
		fake = await startFakeHerdr();
		fake.on("workspace.rename", (req) => ({ result: { type: "workspace_info", workspace: { workspace_id: "w1", number: 1, label: req.params.label, focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w1:t1", agent_status: "working" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "rename", workspace: "w1", label: "pi-herdr v2" }, deps)).text).toBe('workspace w1 renamed "pi-herdr v2"');
		expect(commands(fake)).toEqual([{ method: "workspace.rename", params: { workspace_id: "w1", label: "pi-herdr v2" } }]);
	});

	it("the line says the label the server answers with, never the argument echoed back: a reply without one renames without a label", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.rename", () => ({ result: { type: "pane_info", pane: { ...info } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "rename", pane: "w1:p1", label: "review" }, deps)).text).toBe("pane w1:p1 renamed");
	});

	it("rename without label is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "rename", pane: "w1:p1" }, deps)).rejects.toThrow("herdr-tools: herdr_layout rename — label is missing");
		expect(commands(fake)).toEqual([]);
	});

	it("rename with no target is refused before any command", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "rename", label: "x" }, deps)).rejects.toThrow("herdr-tools: herdr_layout rename — the target is missing: pane, tab or workspace (one)");
		expect(commands(fake)).toEqual([]);
	});

	it("rename with two targets (pane, tab) is refused before any command: un solo objetivo", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "rename", pane: "w1:p1", tab: "w1:t1", label: "x" }, deps)).rejects.toThrow("herdr-tools: herdr_layout rename — pane and tab at once: one single target");
		expect(commands(fake)).toEqual([]);
	});

	it("rename with all three targets names the first pair, still un solo objetivo", async () => {
		fake = await startFakeHerdr();
		const { client, deps } = rig(fake);
		await expect(layout(client, { action: "rename", pane: "w1:p1", tab: "w1:t1", workspace: "w1", label: "x" }, deps)).rejects.toThrow("herdr-tools: herdr_layout rename — pane and tab at once: one single target");
		expect(commands(fake)).toEqual([]);
	});

	it("focus pane (by agent name) → pane.focus; the line names the pane it resolved to", async () => {
		fake = await startFakeHerdr();
		fake.on("pane.focus", (req) => ({ result: { type: "pane_info", pane: { ...info, pane_id: req.params.pane_id, focused: true } } }));
		const { client, deps } = rig(fake, {}, launchedBeta());
		expect((await layout(client, { action: "focus", pane: "beta" }, deps)).text).toBe("focus on pane w2:p1");
		expect(commands(fake)).toEqual([{ method: "pane.focus", params: { pane_id: "w2:p1" } }]);
	});

	it("focus tab → tab.focus; the line names the tab", async () => {
		fake = await startFakeHerdr();
		fake.on("tab.focus", () => ({ result: { type: "tab_info", tab: { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 2, agent_status: "working" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "focus", tab: "w1:t1" }, deps)).text).toBe("focus on tab w1:t1");
		expect(commands(fake)).toEqual([{ method: "tab.focus", params: { tab_id: "w1:t1" } }]);
	});

	it("focus workspace → workspace.focus; the line names the workspace", async () => {
		fake = await startFakeHerdr();
		fake.on("workspace.focus", () => ({ result: { type: "workspace_info", workspace: { workspace_id: "w2", number: 2, label: "nyx", focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w2:t1", agent_status: "idle" } } }));
		const { client, deps } = rig(fake);
		expect((await layout(client, { action: "focus", workspace: "w2" }, deps)).text).toBe("focus on workspace w2");
		expect(commands(fake)).toEqual([{ method: "workspace.focus", params: { workspace_id: "w2" } }]);
	});
});
