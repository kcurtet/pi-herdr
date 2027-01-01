/**
 * NUT-191 (a slice of the spec NUT-61): who may reach whom — `mayReach`, the one admission question every
 * mutating tool asks before anything is typed or moved, answered from the session files under the cache root (a
 * temp dir here, never the real `~`) and the herdr tree; read at every call, never cached.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mayReach, readSessionRecords, type SessionRecords } from "../src/session/admission.ts";
import type { AgentInfo, SessionSnapshot } from "../src/herdr-types.ts";
import { sampleSnapshot } from "./fake-herdr.ts";

const caches: string[] = [];
afterEach(() => {
	for (const dir of caches.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function cache(): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-admission-"));
	caches.push(dir);
	return dir;
}

/**
 * The sample tree plus `gamma`, an agent at `w3:p1` in `/home/kx/dev/gamma`, and `orch`, the agent at `w5Q:p1`
 * (in `/home/kx/dev/main`) — the session that launched gamma in these tests.
 */
function tree(...extra: { name: string | null; paneId: string; cwd: string }[]): SessionSnapshot {
	const base = sampleSnapshot();
	const agents: AgentInfo[] = extra.map((e) => {
		const info: AgentInfo = { terminal_id: `term_${e.paneId}`, terminal_title_stripped: `pi - ${e.cwd.split("/").pop() ?? ""}`, agent: "pi", agent_status: "idle", workspace_id: e.paneId.split(":")[0]!, tab_id: `${e.paneId.split(":")[0]}:t1`, pane_id: e.paneId, focused: false, state_change_seq: 1, cwd: e.cwd, revision: 3 };
		if (e.name !== null) info.name = e.name;
		return info;
	});
	return { ...base, agents: [...base.agents, ...agents] };
}
const GAMMA = tree({ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" }, { name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/main" });
const gamma = { pane_id: "w3:p1", name: "gamma", cwd: "/home/kx/dev/gamma" };

/** The file of session `pane` holding `names` as located launches at the given panes. */
function launchesOf(pane: string, names: { name: string; paneId: string; cwd: string; status?: "live" | "gone" }[]): SessionRecords {
	return {
		paneId: pane,
		records: names.map((n) => ({ name: n.name, topology: "tab", targetId: n.paneId, paneId: n.paneId, tabId: `${n.paneId.split(":")[0]}:t1`, workspaceId: n.paneId.split(":")[0]!, cwd: n.cwd, createdAt: 1, status: n.status ?? "live" })),
		openings: [],
	};
}
const gammaByOrch = () => launchesOf("w5Q:p1", [{ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" }]);

/** A third session: pane `w7B:p1`, cwd `/home/kx/dev/other` — neither gamma's launcher nor seated with it. */
const STRANGER = { paneId: "w7B:p1", cwd: "/home/kx/dev/other" };

describe("mayReach: the three admitted cases and the three refusals (NUT-191, NUT-242, spec D-A…D-F)", () => {
	it("rule (1): the record in the caller's file — the session that launched it is admitted, wherever the agent sits", () => {
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, gamma, [gammaByOrch()], GAMMA)).toEqual({ admitted: true });
		// A `gone` record is still its launcher's (herdr_close's rule, unchanged): nothing else changes for it.
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, gamma, [launchesOf("w5Q:p1", [{ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma", status: "gone" }])], GAMMA)).toEqual({ admitted: true });
	});

	it("rule (1): the caller's own panes that no file holds (its run panes, memory only) are admitted too", () => {
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main", ownPanes: ["w5Q:p3"] }, { pane_id: "w5Q:p3", cwd: "/tmp" }, [], GAMMA)).toEqual({ admitted: true });
		// Another session's run pane is in no file at all: a stranger gets the by-hand refusal.
		expect(mayReach(STRANGER, { pane_id: "w5Q:p3", cwd: "/tmp" }, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — w5Q:p3 was launched by hand; ask the user" });
	});

	it("rule (2): two agents seated in the same cwd reach each other, whatever their files say — the builder and its reviewer (NUT-178)", () => {
		// gamma's record is in orch's file; a session seated in gamma's cwd reaches it all the same.
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" }, gamma, [gammaByOrch()], GAMMA)).toEqual({ admitted: true });
		// And back: the record's owner reaches the stranger seated with its agent, although no file holds the stranger.
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/gamma" }, { pane_id: "w7B:p1", name: "reviewer", cwd: "/home/kx/dev/gamma" }, [gammaByOrch()], GAMMA)).toEqual({ admitted: true });
	});

	it("rule (2) compares real paths: a path that cannot be resolved still normalizes (`.` and a trailing slash)", () => {
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/./gamma/" }, gamma, [gammaByOrch()], GAMMA)).toEqual({ admitted: true });
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma/../other" }, gamma, [gammaByOrch()], GAMMA)).not.toEqual({ admitted: true });
	});

	it("refusal 1: the record in another session's file and the caller seated elsewhere — the launching session's pane, and the path", () => {
		expect(mayReach(STRANGER, gamma, [gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator" });
		// A target without a name is named by its pane alone.
		expect(mayReach(STRANGER, { pane_id: "w3:p1", name: null, cwd: "/home/kx/dev/gamma" }, [gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — w3:p1 was launched by w5Q:p1; ask it to relay, or its orchestrator" });
	});

	it("refusal 2: no record anywhere (typed by hand) — only rule (2) reaches it; a stranger is told to ask the user", () => {
		expect(mayReach(STRANGER, gamma, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by hand; ask the user" });
		// Seated with it, rule (2) admits even with no record: the cwd pair is the one path to a hand-launched agent.
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" }, gamma, [], GAMMA)).toEqual({ admitted: true });
	});

	it("refusal 3: the record's session has no live agent in the tree (it quit, or moved to another pane) — `which is gone; ask the user`", () => {
		const noOrch = tree({ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" });
		expect(mayReach(STRANGER, gamma, [gammaByOrch()], noOrch)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w5Q:p1, which is gone; ask the user" });
		// The cwd pair still reaches it: rule (2) is judged before the owner is.
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" }, gamma, [gammaByOrch()], noOrch)).toEqual({ admitted: true });
	});

	it("rule (3): the caller's own record in the TARGET's file — a launched agent reaches its launcher (NUT-242): the live pair wCM:p1 → w5Q:p1, live or `gone`", () => {
		const WORKTREE = "/home/kx/.local/share/herdr/worktrees/pi-herdr/nut-204";
		const live = tree({ name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/pi-herdr" }, { name: "nut-204", paneId: "wCM:p1", cwd: WORKTREE });
		const orch = { pane_id: "w5Q:p1", name: "orch", cwd: "/home/kx/dev/pi-herdr" };
		const builder = { paneId: "wCM:p1", cwd: WORKTREE };
		const byOrch = (status: "live" | "gone"): SessionRecords => launchesOf("w5Q:p1", [{ name: "nut-204", paneId: "wCM:p1", cwd: WORKTREE, status }]);
		// Neither rule (1) (orch's record is in no file of the builder) nor rule (2) (the worktree is not the launcher's cwd) applies: before NUT-242 this was «launched by hand; ask the user».
		expect(mayReach(builder, orch, [byOrch("live")], live)).toEqual({ admitted: true });
		expect(mayReach(builder, orch, [byOrch("gone")], live)).toEqual({ admitted: true });
		// The negative: a stranger of the same name in another cwd, its record held by another session, is not the launcher's — the refusal is unchanged.
		const stranger = tree({ name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/pi-herdr" }, { name: "nut-204", paneId: "wDX:p1", cwd: "/home/kx/dev/other" }, { name: "other-orch", paneId: "w7B:p1", cwd: "/home/kx/dev/other-orch" });
		const strangerFile = launchesOf("w7B:p1", [{ name: "nut-204", paneId: "wDX:p1", cwd: "/home/kx/dev/other" }]);
		expect(mayReach({ paneId: "wDX:p1", cwd: "/home/kx/dev/other" }, orch, [byOrch("live"), strangerFile], stranger)).toEqual({ admitted: false, refusal: "NOT admitted — orch (w5Q:p1) was launched by hand; ask the user" });
		// A `closed` record is not a launch: the builder whose record ended does not reach its former launcher by this rule.
		expect(mayReach(builder, orch, [launchesOf("w5Q:p1", [{ name: "nut-204", paneId: "wCM:p1", cwd: WORKTREE }])], live)).toEqual({ admitted: true });
		const closed = launchesOf("w5Q:p1", [{ name: "nut-204", paneId: "wCM:p1", cwd: WORKTREE }]);
		closed.records[0]!.status = "closed";
		expect(mayReach(builder, orch, [closed], live)).toEqual({ admitted: false, refusal: "NOT admitted — orch (w5Q:p1) was launched by hand; ask the user" });
	});

	it("a session without HERDR_PANE_ID has no file: nothing is admitted to it — not even by the cwd rule — and the refusal is the one for the target's owner", () => {
		const nobody = { paneId: "", cwd: "/home/kx/dev/gamma" };
		expect(mayReach(nobody, gamma, [gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator" });
		expect(mayReach(nobody, gamma, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by hand; ask the user" });
		// Its own pane (if it had one) counts for nothing either: an empty pane id owns nothing.
		expect(mayReach({ ...nobody, ownPanes: ["w3:p1"] }, gamma, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by hand; ask the user" });
	});

	it("an opening of `herdr_open` names the panes it holds: its session reaches an agent seated in one, another session is refused with the opener named", () => {
		// The opener `w7B:p1` is a live agent here (its cwd is elsewhere), so its refusal is the first one, not «gone».
		const withOpener = tree(
			{ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" },
			{ name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/main" },
			{ name: "reviewer", paneId: "w7B:p1", cwd: "/home/kx/dev/other" },
			{ name: "split-agent", paneId: "w3:p2", cwd: "/home/kx/dev/gamma" },
		);
		const opening: SessionRecords = {
			paneId: "w7B:p1",
			records: [],
			openings: [{ kind: "opening", topology: "workspace", targetId: "w3", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", label: "nyx", cwd: "/home/kx/dev/gamma", createdAt: 1, panes: [{ paneId: "w3:p2", origin: "split" }], status: "live" }],
		};
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/other" }, gamma, [opening], withOpener)).toEqual({ admitted: true });
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/other" }, { pane_id: "w3:p2", name: "split-agent", cwd: "/home/kx/dev/gamma" }, [opening], withOpener)).toEqual({ admitted: true });
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, gamma, [opening], withOpener)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w7B:p1; ask it to relay, or its orchestrator" });
	});

	it("whose file holds the target: the pane it sits in now wins over a stale name in another file (a moved agent's record is current, NUT-64)", () => {
		// w9's file keeps a `gamma` record at an old pane (gone); orch's has it where it sits now.
		const stale = launchesOf("w9:p1", [{ name: "gamma", paneId: "w3:p9", cwd: "/home/kx/dev/gamma", status: "gone" }]);
		expect(mayReach(STRANGER, gamma, [stale, gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator" });
		// By name alone a record still holds its agent: the agent moved to a pane the file does not know yet (the move's poll is 2 s).
		expect(mayReach(STRANGER, { ...gamma, pane_id: "w3:p7" }, [gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p7) was launched by w5Q:p1; ask it to relay, or its orchestrator" });
	});

	it("rule (1) is the caller's OWN file, whatever the ranking says: a stale file of a dead session that holds the same pane and sorts first does not get the live launcher refused «which is gone»", () => {
		const stale: SessionRecords = launchesOf("w1:p9", [{ name: "old-gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma", status: "gone" }]);
		// w1:p9 is in no tree here (its session died) and its file sorts before w5Q:p1's, at the same rank: the ranking names it — for a stranger.
		expect(mayReach(STRANGER, gamma, [stale, gammaByOrch()], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w1:p9, which is gone; ask the user" });
		// The live launcher is admitted all the same: its own file holds the pane the target sits in.
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, gamma, [stale, gammaByOrch()], GAMMA)).toEqual({ admitted: true });
	});

	it("by name alone a record holds its agent only through the cwd too: a launch moved by hand (its record keeps the old pane AND its cwd) is still reached by its launcher; a stale record of the same name with another cwd admits nobody (D-F)", () => {
		// Moved: the record says w3:p1, the agent sits at w3:p7 in the same cwd — nothing else holds it: the launcher reaches it (admission follows the record).
		expect(mayReach({ paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, { ...gamma, pane_id: "w3:p7" }, [gammaByOrch()], GAMMA)).toEqual({ admitted: true });
		// The closed leak: a stranger whose file keeps a stale `gamma` (another cwd, its agent gone) is NOT admitted to a hand-launched `gamma` — no file holds it by pane, the name alone does not count.
		const strangerWithStaleName = launchesOf("w7B:p1", [{ name: "gamma", paneId: "w2:p7", cwd: "/home/kx/dev/other", status: "gone" }]);
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/other" }, { ...gamma, pane_id: "w3:p7" }, [strangerWithStaleName], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p7) was launched by hand; ask the user" });
		// Nor to another session's agent of that name whose record sits where it is: the refusal names that session.
		const newHolder = launchesOf("w9:p1", [{ name: "gamma", paneId: "w3:p7", cwd: "/home/kx/dev/gamma" }]);
		const withHolder = tree({ name: "gamma", paneId: "w3:p1", cwd: "/home/kx/dev/gamma" }, { name: "orch", paneId: "w5Q:p1", cwd: "/home/kx/dev/main" }, { name: "holder", paneId: "w9:p1", cwd: "/home/kx/dev/main" });
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/other" }, { ...gamma, pane_id: "w3:p7" }, [strangerWithStaleName, newHolder], withHolder)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p7) was launched by w9:p1; ask it to relay, or its orchestrator" });
		// A name tie across two files (same name, same cwd, both at old panes) admits neither: the first one is not the launcher by luck of the order.
		const ties = [launchesOf("w1:p9", [{ name: "gamma", paneId: "w3:p8", cwd: "/home/kx/dev/gamma", status: "gone" }]), launchesOf("w9:p1", [{ name: "gamma", paneId: "w3:p9", cwd: "/home/kx/dev/gamma", status: "gone" }])];
		expect(mayReach({ paneId: "w1:p9", cwd: "/home/kx/dev/other" }, { ...gamma, pane_id: "w3:p7" }, ties, GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p7) was launched by hand; ask the user" });
	});

	it("a target herdr reports no cwd for is never seated with anybody (rule 2 needs both cwds)", () => {
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" }, { pane_id: "w3:p1", name: "gamma", cwd: null }, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by hand; ask the user" });
		expect(mayReach({ paneId: "w7B:p1", cwd: "/home/kx/dev/gamma" }, { pane_id: "w3:p1", name: "gamma" }, [], GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by hand; ask the user" });
	});
});

describe("readSessionRecords: every session's file under the cache root, read now", () => {
	it("reads each <pane>.json as the pane in its name with its records and openings; nothing without a cache root or without the directory", () => {
		const root = cache();
		expect(readSessionRecords(root)).toEqual([]);
		expect(readSessionRecords(undefined)).toEqual([]);
		const dir = join(root, "herdr-tools", "launches");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "w5Q:p1.json"), JSON.stringify({ version: 1, records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: "/home/kx/dev/gamma", createdAt: 1, status: "live" }], openings: [] }));
		writeFileSync(join(dir, "w7B:p1.json"), JSON.stringify({ version: 1, records: [], openings: [{ kind: "opening", topology: "pane", targetId: "w1:p3", paneId: "w1:p3", tabId: "w1:t1", workspaceId: "w1", label: "", cwd: "/tmp", createdAt: 2, panes: [], status: "live" }] }));
		// A file that is not one of ours: unreadable as JSON or of another version — loads as what can be trusted of it (nothing), never a throw.
		writeFileSync(join(dir, "w9:p1.json"), "{ not json");
		writeFileSync(join(dir, "w9:p2.json"), JSON.stringify({ version: 99, records: [{ name: "x", topology: "tab" }], openings: [] }));
		writeFileSync(join(dir, "notes.txt"), "ignored: only <pane>.json files are session files");
		expect(readSessionRecords(root)).toEqual([
			{ paneId: "w5Q:p1", records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: "/home/kx/dev/gamma", createdAt: 1, status: "live" }], openings: [] },
			{ paneId: "w7B:p1", records: [], openings: [{ kind: "opening", topology: "pane", targetId: "w1:p3", paneId: "w1:p3", tabId: "w1:t1", workspaceId: "w1", label: "", cwd: "/tmp", createdAt: 2, panes: [], status: "live" }] },
			{ paneId: "w9:p1", records: [], openings: [] },
			{ paneId: "w9:p2", records: [], openings: [] },
		]);
	});

	it("is read live at every call: a file that appears between two calls is in the second one — no cache outlives the call", () => {
		const root = cache();
		expect(readSessionRecords(root)).toEqual([]);
		const dir = join(root, "herdr-tools", "launches");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "w5Q:p1.json"), JSON.stringify({ version: 1, records: [{ name: "gamma", topology: "tab", targetId: "w3:p1", paneId: "w3:p1", tabId: "w3:t1", workspaceId: "w3", cwd: "/home/kx/dev/gamma", createdAt: 1, status: "live" }], openings: [] }));
		expect(readSessionRecords(root).map((s) => s.paneId)).toEqual(["w5Q:p1"]);
		expect(mayReach(STRANGER, gamma, readSessionRecords(root), GAMMA)).toEqual({ admitted: false, refusal: "NOT admitted — gamma (w3:p1) was launched by w5Q:p1; ask it to relay, or its orchestrator" });
	});
});
