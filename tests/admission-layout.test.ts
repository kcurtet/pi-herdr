/**
 * NUT-194 (spec NUT-61): `herdr_layout` asks who may reach whom before anything moves — of every pane it names as
 * `pane` and `targetPane`, in the seven actions; never of a tab or a workspace. The admission and its three refusals
 * are NUT-191's (admission.ts, tests/admission.test.ts); what is pinned here is the wiring: nothing sent on a refusal,
 * the own pane moved into another workspace's tab as today, and `force` unknown.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { layout, type LayoutArgs } from "../src/intents/layout.ts";
import { LAUNCHES_DIR } from "../src/session/launch-store.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
const caches: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const dir of caches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A session's pane: its env and its cwd. */
interface Seat {
	paneId: string;
	cwd: string;
}

/** A cache root whose only session file is `holder`'s, holding `beta`'s (w2:p1) launch record. */
function cacheWithBetaLaunchedBy(holder: string): string {
	const root = mkdtempSync(join(tmpdir(), "herdr-admission-layout-"));
	caches.push(root);
	mkdirSync(join(root, "herdr-tools", "launches"), { recursive: true });
	writeFileSync(
		join(root, "herdr-tools", "launches", `${holder}.json`),
		JSON.stringify({ version: 1, records: [{ name: "beta", topology: "tab", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/home/kx/dev/nyx", createdAt: 1, status: "live" }], openings: [] }),
	);
	return root;
}

/** The session w1:p1 (alpha, in ~/dev/pi-herdr) with a cache root: what this session launched is in its file, the rest is the cwd rule's. */
function rig(server: FakeHerdr, seat: Seat, cacheRoot: string): { client: HerdrClient; call: (args: LayoutArgs & Record<string, unknown>) => Promise<string> } {
	const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: server.socketPath, HERDR_PANE_ID: seat.paneId, HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
	const client = createClient({ env });
	return { client, call: async (args) => (await layout(client, args, { env, cwd: seat.cwd, cacheRoot })).text };
}

/** The layout commands the fake received (ping and snapshots excluded). */
function commands(server: FakeHerdr): string[] {
	return server.requests.filter((r) => r.method !== "ping" && r.method !== "session.snapshot").map((r) => r.method);
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

/** Every action with `pane` = beta, an agent of another session: one call each, nothing sent. */
const SEVEN: [string, Record<string, unknown>][] = [
	["move", { pane: "beta", tab: "w1:t1" }],
	["swap", { pane: "beta", direction: "right" }],
	["resize", { pane: "beta", direction: "down" }],
	["zoom", { pane: "beta" }],
	["split", { pane: "beta" }],
	["rename", { pane: "beta", label: "x" }],
	["focus", { pane: "beta" }],
];

describe("herdr_layout asks who may reach whom (NUT-194, spec NUT-61)", () => {
	it("another session's agent as `pane` → each of the seven actions refuses with the spec's line, nothing sent, no pane created", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server, { paneId: "w1:p2", cwd: "/tmp" }, cacheWithBetaLaunchedBy("w2:p2"));
		for (const [action, args] of SEVEN) {
			expect(await messageOf(r.call({ action, ...args }))).toBe(`herdr-tools: herdr_layout ${action} pane "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator`);
		}
		expect(server.snapshot().panes).toHaveLength(4);
		expect(commands(server)).toEqual([]);
	});

	it("another session's agent as `targetPane` of a move and of a swap → refused, nothing sent; the same pane as `pane` moves when its record is this session's", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const cacheRoot = cacheWithBetaLaunchedBy("w2:p2");
		server.on("pane.move", (req) => ({ result: { type: "pane_move", move_result: { changed: true, previous_pane_id: req.params.pane_id, pane: { pane_id: req.params.pane_id, tab_id: "w2:t1", workspace_id: "w2" } } } }));
		// The source pane (w1:p2, seated with the caller) is admitted: it is the anchor that refuses.
		const other = rig(server, { paneId: "w1:p2", cwd: "/home/kx/dev/pi-herdr" }, cacheRoot);
		expect(await messageOf(other.call({ action: "move", pane: "w1:p2", tab: "w2:t1", targetPane: "beta" }))).toBe('herdr-tools: herdr_layout move targetPane "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(await messageOf(other.call({ action: "swap", pane: "w1:p2", targetPane: "beta" }))).toBe('herdr-tools: herdr_layout swap targetPane "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(commands(server)).toEqual([]);
		// The destination tab of another workspace is never asked: this session's own pane moves into it as today.
		expect(await other.call({ action: "move", pane: "w1:p2", tab: "w2:t1" })).toBe("pane w1:p2 moved to tab w2:t1");
		expect(commands(server)).toEqual(["pane.move"]);
	});

	it("a tab or a workspace as the target of rename or focus is never asked; a pane typed by hand is `launched by hand` unless the caller shares its cwd", async () => {
		const server = await startFakeHerdr();
		fake = server;
		server.on("tab.rename", (req) => ({ result: { type: "tab_info", tab: { tab_id: req.params.tab_id, label: req.params.label } } }));
		server.on("pane.rename", (req) => ({ result: { type: "pane_info", pane: { pane_id: req.params.pane_id, label: req.params.label } } }));
		server.on("workspace.focus", () => ({ result: { type: "workspace_info", workspace: { workspace_id: "w1" } } }));
		const r = rig(server, { paneId: "w2:p2", cwd: "/home/kx/dev/nyx" }, cacheWithBetaLaunchedBy("w2:p2"));
		expect(await messageOf(r.call({ action: "rename", pane: "w1:p1", label: "x" }))).toBe('herdr-tools: herdr_layout rename pane "w1:p1" — NOT admitted — alpha (w1:p1) was launched by hand; ask the user');
		expect(await messageOf(r.call({ action: "focus", pane: "w1:p1" }))).toBe('herdr-tools: herdr_layout focus pane "w1:p1" — NOT admitted — alpha (w1:p1) was launched by hand; ask the user');
		expect(await messageOf(r.call({ action: "split", pane: "w1:p2" }))).toBe('herdr-tools: herdr_layout split pane "w1:p2" — NOT admitted — w1:p2 was launched by hand; ask the user');
		expect(commands(server)).toEqual([]);
		// On the wire: the tab and the workspace go without a snapshot; the one read belongs to the pane rename that follows.
		const mark = server.requests.length;
		expect(await r.call({ action: "rename", tab: "w1:t1", label: "x" })).toBe('tab w1:t1 renamed "x"');
		expect(await r.call({ action: "focus", workspace: "w1" })).toBe("focus on workspace w1");
		expect(await r.call({ action: "rename", pane: "beta", label: "b" })).toBe('pane w2:p1 renamed "b"');
		expect(server.requests.slice(mark).map((r) => r.method)).toEqual(["tab.rename", "workspace.focus", "session.snapshot", "pane.rename"]);
	});
});
