/**
 * NUT-193 (spec NUT-61): `herdr_keys` and `herdr_run` (with a `pane`) ask who may reach whom before typing — a
 * bare pane counts the same as an agent. The admission and its three refusals are NUT-191's (admission.ts,
 * tests/admission.test.ts, tests/send-ask.test.ts); what is pinned here is the wiring: nothing typed on a refusal,
 * the two rules through these two tools, the own pane of `herdr_run` untouched, and `force` unknown.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type HerdrClient } from "../src/client/herdr.ts";
import { HerdrToolsError } from "../src/errors.ts";
import { sendKeys } from "../src/intents/keys.ts";
import { openPanel } from "../src/intents/open.ts";
import { runCommand, type RunResult } from "../src/intents/run.ts";
import { LAUNCHES_DIR, fileLaunchStore } from "../src/session/launch-store.ts";
import { OwnedRegistry } from "../src/session/owned.ts";
import { startFakeHerdr, type FakeHerdr } from "./fake-herdr.ts";

let fake: FakeHerdr | undefined;
const caches: string[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	for (const dir of caches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A session's pane: its env and its cwd. `w1:p1` is alpha of the sample tree, so the caller's own session is live (a bare caller would answer «gone»). */
interface Seat {
	paneId: string | undefined;
	cwd: string;
}
const CALLER: Seat = { paneId: "w1:p1", cwd: "/tmp" };
/** Another session: w2:p2 is the claude agent of the sample tree, so its file's records answer «launched by» it, never «gone». */
const OTHER: Seat = { paneId: "w2:p2", cwd: "/home/kx/dev/nyx" };

interface Rig {
	client: HerdrClient;
	env: Record<string, string | undefined>;
	owned: OwnedRegistry;
	keys(args: Record<string, unknown>): Promise<string>;
	run(args: Record<string, unknown>): Promise<RunResult>;
	open(args: Record<string, unknown>): ReturnType<typeof openPanel>;
}

/** A temporary cache root whose only session file is `holder`'s, holding `beta`'s (w2:p1) launch record. */
function cacheWithBetaLaunchedBy(holder: string): string {
	const root = mkdtempSync(join(tmpdir(), "herdr-admission-keys-run-"));
	caches.push(root);
	mkdirSync(join(root, "herdr-tools", "launches"), { recursive: true });
	writeFileSync(
		join(root, "herdr-tools", "launches", `${holder}.json`),
		JSON.stringify({ version: 1, records: [{ name: "beta", topology: "tab", targetId: "w2:p1", paneId: "w2:p1", tabId: "w2:t1", workspaceId: "w2", cwd: "/home/kx/dev/nyx", createdAt: 1, status: "live" }], openings: [] }),
	);
	return root;
}

/** A cache root with nothing in it yet: the session files are written here as the sessions open and launch. */
function freshCache(): string {
	const root = mkdtempSync(join(tmpdir(), "herdr-admission-keys-run-"));
	caches.push(root);
	return root;
}

function rig(server: FakeHerdr, seat: Seat, cacheRoot?: string): Rig {
	const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: server.socketPath, HERDR_PANE_ID: seat.paneId, HERDR_WORKSPACE_ID: "w1", HOME: "/home/kx" };
	const client = createClient({ env });
	// Like index.ts: the openings go to this session's file under the cache root (NUT-150); the run panes stay in memory.
	const owned = new OwnedRegistry(cacheRoot === undefined || seat.paneId === undefined ? undefined : fileLaunchStore(join(cacheRoot, LAUNCHES_DIR, `${seat.paneId}.json`)));
	const runPanes = (): string[] => owned.live().filter((r) => r.kind === "run").map((r) => r.paneId);
	const admission = { cwd: seat.cwd, cacheRoot, ownPanes: runPanes() };
	return {
		client,
		env,
		owned,
		keys: (args) => sendKeys(client, args, { env, ...admission }),
		// Like index.ts: one cwd is both the caller's (the admission's rule 2) and the own pane's default.
		run: (args) => runCommand(client, args, { env, cwd: seat.cwd, owned, cacheRoot, ownPanes: runPanes() }),
		open: (args) => openPanel(client, args, { env, cwd: "/tmp", owned }),
	};
}

/** The typed requests of a call: nothing among them on a refusal. */
const typed = (server: FakeHerdr): string[] => server.requests.filter((r) => ["pane.send_keys", "agent.send_keys", "pane.send_text"].includes(r.method)).map((r) => r.method);

async function messageOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "";
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

describe("herdr_keys and herdr_run ask who may reach whom (NUT-193, spec NUT-61)", () => {
	it("a pane this session opened with herdr_open → keys and run work as today; another session naming it is refused, nothing typed, naming that session", async () => {
		const server = await startFakeHerdr();
		fake = server;
		// The cache root is the opening's cwd too: rule (2) would admit a caller seated there anyway, so it is the file that admits.
		const cacheRoot = freshCache();
		const me = rig(server, CALLER, cacheRoot);
		const opened = await me.open({ topology: "tab", label: "build", cwd: cacheRoot });
		// From this session: admitted by rule (1), seated elsewhere or not.
		expect(await me.keys({ target: opened.paneId, keys: ["enter"] })).toBe(`Keys sent to ${opened.paneId}: enter`);
		expect((await me.run({ command: "ls", pane: opened.paneId })).paneId).toBe(opened.paneId);
		// Another session (live, elsewhere): refused naming this session's pane — by keys and by run alike.
		const other = rig(server, OTHER, cacheRoot);
		expect(await messageOf(other.keys({ target: opened.paneId, keys: ["enter"] }))).toBe(`herdr-tools: herdr_keys target "${opened.paneId}" — NOT admitted — ${opened.paneId} was launched by w1:p1; ask it to relay, or its orchestrator`);
		expect(await messageOf(other.run({ command: "ls", pane: opened.paneId }))).toBe(`herdr-tools: herdr_run pane "${opened.paneId}" — NOT admitted — ${opened.paneId} was launched by w1:p1; ask it to relay, or its orchestrator`);
		// The keys and the command of this session; the other session typed nothing.
		expect(typed(server)).toEqual(["pane.send_keys", "pane.send_text", "pane.send_keys"]);
	});

	it("a shell typed by hand (no record anywhere): a session in another cwd → `launched by hand; ask the user`; in the same cwd → keys and run work", async () => {
		const server = await startFakeHerdr();
		fake = server;
		// w1:p2 is the sample's bare pane, in /home/kx/dev/pi-herdr.
		const stranger = rig(server, OTHER, undefined);
		expect(await messageOf(stranger.keys({ target: "w1:p1", keys: ["enter"] }))).toBe("herdr-tools: herdr_keys target \"w1:p1\" — NOT admitted — alpha (w1:p1) was launched by hand; ask the user");
		expect(await messageOf(stranger.run({ command: "ls", pane: "w1:p1" }))).toBe("herdr-tools: herdr_run pane \"w1:p1\" — NOT admitted — alpha (w1:p1) was launched by hand; ask the user");
		expect(typed(server)).toEqual([]);
		// Same cwd (rule 2): a bare pane and an agent alike.
		const neighbour = rig(server, { paneId: "w2:p2", cwd: "/home/kx/dev/pi-herdr" }, undefined);
		expect(await neighbour.keys({ target: "w1:p1", keys: ["enter"] })).toBe("Keys sent to w1:p1: enter");
		expect((await neighbour.run({ command: "ls", pane: "w1:p2" })).paneId).toBe("w1:p2");
	});

	it("an agent whose record sits in another session's file → both tools refuse, naming that session's pane, nothing typed", async () => {
		const server = await startFakeHerdr();
		fake = server;
		const r = rig(server, CALLER, cacheWithBetaLaunchedBy("w2:p2"));
		expect(await messageOf(r.keys({ target: "beta", keys: ["enter"] }))).toBe('herdr-tools: herdr_keys target "beta" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(await messageOf(r.run({ command: "ls", pane: "w2:p1" }))).toBe('herdr-tools: herdr_run pane "w2:p1" — NOT admitted — beta (w2:p1) was launched by w2:p2; ask it to relay, or its orchestrator');
		expect(typed(server)).toEqual([]);
	});

	it("a session without HERDR_PANE_ID → nothing typed, the refusal is D-D's; herdr_run without pane still opens its own pane and runs", async () => {
		const server = await startFakeHerdr();
		fake = server;
		// Seated in the target's cwd: without a pane nothing is admitted, not even rule (2).
		const nobody = rig(server, { paneId: undefined, cwd: "/home/kx/dev/pi-herdr" }, undefined);
		expect(await messageOf(nobody.keys({ target: "w1:p1", keys: ["enter"] }))).toBe("herdr-tools: herdr_keys target \"w1:p1\" — NOT admitted — alpha (w1:p1) was launched by hand; ask the user");
		expect(await messageOf(nobody.run({ command: "ls", pane: "w1:p2" }))).toBe('herdr-tools: herdr_run pane "w1:p2" — NOT admitted — w1:p2 was launched by hand; ask the user');
		expect(typed(server)).toEqual([]);
		// Without `pane` nothing is asked — and without HERDR_PANE_ID there is no pane to split from, as before.
		await expect(nobody.run({ command: "ls" })).rejects.toThrow(/^herdr-tools: herdr_run — HERDR_PANE_ID absent/);
		expect(typed(server)).toEqual([]);
		// With a pane: the own pane opens and runs as today.
		const me = rig(server, CALLER, undefined);
		const out = await me.run({ command: "echo FIN" });
		expect(out).toMatchObject({ own: true, closed: false, timedOut: false });
		expect(server.requests.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
	});
});
