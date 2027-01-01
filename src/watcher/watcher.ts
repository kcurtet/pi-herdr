/**
 * The extension's own watcher (#92; spec D25): ONE in-process timer asks `herdr agent get`
 * for every live launch of this session and a state transition (v1's rules, transitions.ts)
 * delivers a message that starts the launcher's turn — the protocol line (`SETTLED <idle|done>
 * <name> <pane>` · `BLOCKED` · `MOVED` · `GONE` · `TIMEOUT`) and at most `WATCHER_LINES` clean lines.
 * Nothing waits inside a tool, nothing is persisted here: what the watcher needs to resume — the
 * record with its prompt's stamp and its timeout — is the registry's to keep (NUT-169), and a reloaded
 * session re-arms on what it re-adopts. §6.3 anti-blip stays: a settle candidate is confirmed with a
 * second read before it is told.
 */
import { readWithWorkingFallback, type HerdrClient } from "../client/herdr.ts";
import { closeLaunch } from "../intents/close.ts";
import { HerdrMethodError, withoutPrefix } from "../errors.ts";
import type { Git } from "../intents/worktree.ts";
import type { AgentStatus } from "../herdr-types.ts";
import { lastCleanLines, rawWindowFor } from "../readclean.ts";
import type { LaunchRecord, LaunchRegistry } from "../session/launches.ts";
import { advance, type Watched } from "./transitions.ts";

export const WATCH_POLL_MS = 2000;
/** The notice's budget of clean lines after the protocol line. */
export const WATCHER_LINES = 12;

export type WatcherClient = Pick<HerdrClient, "getAgent" | "readAgent" | "readPane" | "closeTab" | "closePane" | "closeWorkspace" | "removeWorktree" | "snapshot">;

export interface WatcherDependencies {
	client: WatcherClient;
	launches: Pick<LaunchRegistry, "live" | "pending" | "markClosed" | "markClosing" | "markNotClosed" | "markGone" | "markMoved" | "sharingWith">;
	/** Gets each notice: the session delivers it as a message that starts the launcher's turn. */
	deliver: (text: string) => void;
	/** #94: a worktree launch is judged with git when it closes (D7). */
	git: Git;
	/** The poll's period; the tests' seam (the production default is 2 s). */
	pollMs?: number;
}
/** What a poll works with: the dependencies plus whether the watcher is still running. */
interface PollContext extends WatcherDependencies {
	/** False once `stop()` ran: a poll in flight ends quietly, delivering nothing (the session may be gone). */
	active(): boolean;
}

export interface Watcher {
	/** Starts the timer if it is not running (idempotent); it never keeps the process alive. */
	start(): void;
	stop(): void;
}

export function createWatcher(deps: WatcherDependencies): Watcher {
	const watched = new Map<LaunchRecord, Watched>();
	// NUT-246: the run each watched state was seeded for — a bump (a new turn on a live record) seeds again.
	const runs = new Map<LaunchRecord, number>();
	// A delivery that throws (the session it reported to is gone, a handler that refuses) is swallowed: a notice nobody can
	// receive is not an error, and an unhandled rejection would be. There is nothing to log it to.
	const deliver = (text: string): void => {
		try {
			deps.deliver(text);
		} catch {
			// Swallowed on purpose.
		}
	};
	const ctx: PollContext = { ...deps, deliver, active: () => running };
	let timer: NodeJS.Timeout | undefined;
	let ticking = false;
	let running = false;

	function tick(): void {
		if (ticking) return;
		ticking = true;
		void poll(ctx, watched, runs).finally(() => {
			ticking = false;
		});
	}

	return {
		start() {
			if (timer !== undefined) return;
			running = true;
		timer = setInterval(tick, deps.pollMs ?? WATCH_POLL_MS);
		// Never keeps the process alive: the timer is the session's guest, not its host.
		timer.unref();
		},
		stop() {
			running = false;
			if (timer === undefined) return;
			clearInterval(timer);
			timer = undefined;
		},
	};
}

/** One poll of every live launch: sequentially, one herdr question at a time; a failed question decides nothing. */
async function poll(ctx: PollContext, watched: Map<LaunchRecord, Watched>, runs: Map<LaunchRecord, number>): Promise<void> {
	for (const rec of ctx.launches.live()) {
		// Checked per record: after stop() the loop ends here, and a poll in flight never reaches the next one.
		if (!ctx.active()) return;
		if (!followable(ctx, rec)) continue;
		// NUT-246: a record given a new turn (`run` bumped) is seeded again — working from that prompt, its clock the call's — whatever the last poll saw.
		const run = rec.run ?? 0;
		let state = watched.get(rec);
		if (state === undefined || runs.get(rec) !== run) {
			state = seed(rec);
			watched.set(rec, state);
			runs.set(rec, run);
		}
		await watchOne(ctx, state, rec);
	}
}

/** Only what this session prompted is followed: an un-prompted launch is the user's, never told; a `gone` one (NUT-169) was told already — the in-session GONE, or the load finding nobody by that name; a `closing` one (NUT-204) is going away on purpose — never polled, never told GONE. */
function followable(ctx: PollContext, rec: LaunchRecord): boolean {
	return rec.prompted === true && rec.status === "live" && !ctx.launches.pending(rec.name);
}

/**
 * A prompted launch is working from its start: its clock runs from the prompt (`promptedAt`,
 * stamped when the prompt went) and a turn shorter than the poll is still seen as a settle.
 */
function seed(rec: LaunchRecord): Watched {
	const deadline = rec.promptedAt !== undefined && rec.timeoutMs !== undefined ? rec.promptedAt + rec.timeoutMs : undefined;
	return { last: "working", deadline };
}

function isGone(err: unknown): boolean {
	return err instanceof HerdrMethodError && err.code === "agent_not_found";
}

async function watchOne(ctx: PollContext, state: Watched, rec: LaunchRecord): Promise<void> {
	const read = async (): Promise<AgentStatus | undefined> => {
		try {
			const info = await ctx.client.getAgent(rec.name);
			// NUT-64: answered at another pane or tab — the agent was moved (`herdr_layout move`: another tab of the same
			// workspace keeps the pane id, another workspace renumbers it). Told first — the pane twice when only the tab
			// changed — then the record follows: the settle below, the reads and herdr_close use where it is now. GONE is the name's alone.
			if (info.pane_id !== rec.paneId || info.tab_id !== rec.tabId) {
				if (ctx.active()) ctx.deliver(`MOVED ${rec.name} ${rec.paneId} ${info.pane_id}`);
				ctx.launches.markMoved(rec, { paneId: info.pane_id, tabId: info.tab_id, workspaceId: info.workspace_id });
			}
			return info.agent_status;
		} catch (err) {
			if (!isGone(err)) return undefined;
			// NUT-197: a new poll never starts for an ended record (followable says no), but this read was already out when herdr_close ended it — nothing to mark or tell; a record already gone is left alone the same way.
			if (rec.status !== "live") return undefined;
			// NUT-169: the record says gone — written, so it is never polled again (followable says no), by this instance or the next, and still closable by name.
			ctx.launches.markGone(rec);
			if (ctx.active()) ctx.deliver(`GONE ${rec.name} ${rec.paneId}`);
			return undefined;
		}
	};
	let status = await read();
	// NUT-204: the record began closing while the read was out — nothing more is told for it, whatever the read answered.
	if (status === undefined || !ctx.active() || rec.status !== "live") return;
	// §6.3 anti-blip: the settle candidate is re-read before it is told; the re-read is the reading.
	if (state.last === "working" && (status === "idle" || status === "done")) {
		status = await read();
		if (status === undefined || !ctx.active() || rec.status !== "live") return;
	}
	const transition = advance(state, status, Date.now());
	if (transition.kind === "none") return;
	const head =
		transition.kind === "settled" ? `SETTLED ${transition.state} ${rec.name} ${rec.paneId}` : transition.kind === "blocked" ? `BLOCKED ${rec.name} ${rec.paneId}` : `TIMEOUT ${rec.name} ${rec.paneId}`;
	const lines = await outputLines(ctx, rec);
	if (!ctx.active()) return;
	const tail = transition.kind === "settled" && rec.close === true ? await closeLaunched(ctx, rec) : undefined;
	ctx.deliver([head, ...lines, ...(tail === undefined ? [] : [tail])].join("\n"));
}

/** The agent's last clean lines; a working agent's visible screen when herdr refuses its history; unreadable → one line says so. */
async function outputLines(ctx: PollContext, rec: LaunchRecord): Promise<string[]> {
	const rawLines = rawWindowFor(WATCHER_LINES);
	try {
		const output = await readWithWorkingFallback(ctx.client, { rawLines, paneId: rec.paneId }, () => ctx.client.readAgent(rec.name, { rawLines }));
		return lastCleanLines(output.text, WATCHER_LINES);
	} catch (err) {
		return [`(no output captured — ${withoutPrefix(err)})`];
	}
}

/** `close: true` — a clean settle closes what was launched (`herdr_close`'s own path, D7 included); a failed or refused close keeps the record live for `herdr_close`. */
async function closeLaunched(ctx: PollContext, rec: LaunchRecord): Promise<string> {
	const where = `${rec.topology} ${rec.targetId}`;
	const line = await closeLaunch({ deps: { client: ctx.client, git: ctx.git }, launches: ctx.launches, rec });
	// A worktree's close says what became of the checkout and the branch; a plain close is the CLOSED line itself.
	return rec.status === "closed" ? `CLOSED ${where}${rec.branch ? ` — ${line}` : ""}` : `⚠ ${line}`;
}
