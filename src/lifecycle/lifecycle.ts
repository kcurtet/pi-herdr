/**
 * Lifecycle of this session's dispatches (spec §6.2, §6.3): subscription signals
 * → snapshot diff → transitions → notifications / auto-close.
 *
 * Invariants:
 *   - nothing is ever decided on an event's payload: every signal re-reads the
 *     snapshot (debounced by the feed, serialized here);
 *   - `blocked` never closes; `gone` never closes (the pane is already gone);
 *   - a settle is `working → idle|done` only (no settle without a seen working);
 *   - before acting on a settle the agent is re-checked (`agent.get`): still
 *     working = blip, suppressed with zero effects;
 *   - a record is marked closed only once its topology IS closed: a failed close
 *     leaves it live (the settle says so) so `herdr_close` can retry;
 *   - a failure never eats a notification: it travels as a note in the event.
 *
 * Resume (#36, spec §6.1): the registry is rebuilt from the session before the
 * feed starts; `reconcile` then takes ONE snapshot and, for every live record,
 * either watches the agent again where it is now or — the agent is gone from
 * herdr — closes the record without a close call (there is nothing left to
 * close), running its pending worktree cleanup exactly once.
 */
import { readWithWorkingFallback, type HerdrClient } from "../client/herdr.ts";
import { closeTopology } from "../client/topology.ts";
import { HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { lastCleanLines, rawWindowFor, READ_DEFAULT_LINES } from "../readclean.ts";
import { type CloseOutcome, type DispatchRecord, DispatchRegistry } from "./registry.ts";
import { blockedNotice, goneNotice, KEEP_OPEN_NOTE, NO_OUTPUT, settledNotice, unreadableOutput } from "./notify.ts";
import { diffSnapshot, isSettleCandidate, type LastStatus, type Transition } from "./transitions.ts";

export type DispatchNotification =
	| { kind: "settled"; agent: string; state: AgentStatus; keepOpen: boolean; content: string }
	| { kind: "blocked"; agent: string; content: string }
	| { kind: "gone"; agent: string; content: string };

/** What one `reconcile` did to the live records it found. */
export interface ReconcileReport {
	/** Watched again, with the status herdr reports right now (it is the baseline). */
	rewatched: { agent: string; status: AgentStatus }[];
	/** Closed here: the agent is gone from herdr. Nothing was closed by call. `notes`: the worktree cleanup's. */
	absent: { agent: string; notes: string[] }[];
}

export interface LifecycleDeps {
	client: HerdrClient;
	registry: DispatchRegistry;
	/** Every notification is a turn-triggering message in pi (index.ts decides how). */
	emit: (notification: DispatchNotification) => void;
	/** A refresh failed for a reason other than "herdr is gone" — reported, never thrown. */
	onError?: (err: unknown) => void;
	/** Settle output: clean lines of the agent's last turn. */
	settleLines?: number;
	/** The watched set changed (a dispatch registered, closed or gone): the caller refreshes its subscription. */
	onWatchedChanged?: () => void | Promise<void>;
	/**
	 * Conservative worktree cleanup of a dispatch (spec §5.4, built by #38): resolves with the
	 * notes (kept because dirty / unmerged, a failure, …). Only the reconcile of a resume calls
	 * it today, for a record whose agent is gone — exactly once.
	 */
	cleanupWorktree?: (record: DispatchRecord) => Promise<string[]>;
}

export interface RegisterInput {
	record: Omit<DispatchRecord, "status">;
	/** The agent as herdr answered the prompt: the first `last` status of the pane. */
	initial: AgentInfo;
}

export interface DispatchLifecycle {
	/** Watches the pane: status baseline, subscription, first blocked notice if it already is. */
	register(input: RegisterInput): void;
	/** The feed says the snapshot may be stale: read it, diff, act. Serialized; re-reads if a signal lands mid-read. */
	invalidate(): Promise<void>;
	/** `herdr_close`: closes a live dispatch of this session. Idempotent per record. */
	close(name: string): Promise<CloseOutcome>;
	/** `session_shutdown`: close everything live; one failure never stops the rest, never throws. */
	closeAll(): Promise<CloseOutcome[]>;
	/**
	 * `session_start` with live records restored (spec §6.1): one snapshot, then each live
	 * record is either watched again where its agent is now, or closed because the agent is
	 * gone. Rejects when the snapshot cannot be read: nothing was decided, everything stays live.
	 */
	reconcile(): Promise<ReconcileReport>;
	/** Panes with a live dispatch (the per-pane status subscriptions). */
	watchedPaneIds(): string[];
}

export function createLifecycle(deps: LifecycleDeps): DispatchLifecycle {
	const { client, registry } = deps;
	const last: LastStatus = new Map();
	const settleLines = deps.settleLines ?? READ_DEFAULT_LINES;
	let cycle: Promise<void> | undefined;
	let dirty = false;

	function watchedPaneIds(): string[] {
		return registry.live().map((r) => r.paneId);
	}

	function register({ record, initial }: RegisterInput): void {
		registry.add({ ...record, status: "live" });
		watch(record.paneId, record.agent, initial, { notifyBlocked: true });
	}

	/** The baseline of a watched pane: what herdr reports now is where transitions are counted from. */
	function watch(paneId: string, agent: string, initial: AgentInfo, opts: { notifyBlocked: boolean }): void {
		last.set(paneId, initial.agent_status);
		if (opts.notifyBlocked && initial.agent_status === "blocked") deps.emit({ kind: "blocked", agent, content: blockedNotice(agent) });
		void deps.onWatchedChanged?.();
	}

	async function reconcile(): Promise<ReconcileReport> {
		const snapshot = await client.snapshot();
		const report: ReconcileReport = { rewatched: [], absent: [] };
		for (const rec of registry.live()) {
			// Already watched in this runtime (its pane has a baseline): a second reconcile changes nothing.
			if (last.has(rec.paneId)) continue;
			const agent = snapshot.agents.find((a) => a.name === rec.agent);
			if (!agent) {
				// Gone from herdr: the pane is not there to close. The record closes in the same pass,
				// so the cleanup runs once — a failed one is a note, never a reason to stay live.
				const notes = await cleanupWorktreeOf(rec);
				registry.markClosed(rec.agent);
				report.absent.push({ agent: rec.agent, notes });
				continue;
			}
			const where = registry.relocate(rec.agent, { paneId: agent.pane_id, tabId: agent.tab_id, workspaceId: agent.workspace_id }) ?? rec;
			// A blocked agent is reported in the start's summary, not as a turn-triggering event: nothing is triggered at session start.
			watch(where.paneId, where.agent, agent, { notifyBlocked: false });
			report.rewatched.push({ agent: where.agent, status: agent.agent_status });
		}
		return report;
	}

	async function cleanupWorktreeOf(rec: DispatchRecord): Promise<string[]> {
		if (!rec.worktree || !deps.cleanupWorktree) return [];
		try {
			return await deps.cleanupWorktree(rec);
		} catch (err) {
			return [`cleanup del worktree ${rec.worktree.dir} falló: ${withoutPrefix(err)}`];
		}
	}

	/**
	 * One refresh cycle at a time. A signal that lands mid-read asks for one more read and gets
	 * the promise of the cycle in progress — so it resolves only when that extra read is done
	 * (the feed waits on it before resubscribing against a possibly stale set).
	 */
	function invalidate(): Promise<void> {
		if (cycle) {
			dirty = true;
			return cycle;
		}
		cycle = runCycle().finally(() => {
			cycle = undefined;
		});
		return cycle;
	}

	async function runCycle(): Promise<void> {
		do {
			dirty = false;
			await refreshOnce();
		} while (dirty);
	}

	async function refreshOnce(): Promise<void> {
		let snapshot;
		try {
			snapshot = await client.snapshot();
		} catch (err) {
			// "sin herdr" is the feed's business (it reconnects); anything else is worth a visible notice.
			if (!(err instanceof HerdrUnavailableError)) deps.onError?.(err);
			return;
		}
		// Watched: panes with a status baseline, plus live records without one (a rollback whose
		// close failed): those are orphans herdr_close must still be able to close, so only a
		// vanished pane ends them — a bare pane (agent absent) is not "gone" for them.
		const orphans = registry.live().map((r) => r.paneId).filter((id) => !last.has(id));
		const transitions = diffSnapshot(last, snapshot, new Set([...last.keys(), ...orphans]));
		for (const transition of transitions) {
			if (orphans.includes(transition.paneId) && !(transition.kind === "gone" && transition.reason === "pane cerrado")) continue;
			await handle(transition);
		}
	}

	async function handle(transition: Transition): Promise<void> {
		const records = registry.byPane(transition.paneId);
		if (records.length === 0) {
			last.delete(transition.paneId);
			return;
		}
		if (transition.kind === "gone") {
			last.delete(transition.paneId);
			for (const rec of records) {
				registry.markClosed(rec.agent);
				deps.emit({ kind: "gone", agent: rec.agent, content: goneNotice(rec.agent, transition.reason) });
			}
			void deps.onWatchedChanged?.();
			return;
		}
		const to = transition.to;
		if (isSettleCandidate(transition) && records.some((r) => !r.keepOpen)) {
			// Anti-blip (spec §6.3): a settle that will close something is verified first.
			const verified = await verify(records[0]);
			if (verified === undefined) return; // herdr unreachable: leave `last` as is, the next refresh retries
			if (verified.working) {
				last.set(transition.paneId, "working");
				return;
			}
		}
		last.set(transition.paneId, to);
		if (isSettleCandidate(transition)) {
			for (const rec of records) await settle(rec, to);
			return;
		}
		if (to === "blocked") {
			for (const rec of records) deps.emit({ kind: "blocked", agent: rec.agent, content: blockedNotice(rec.agent) });
			return;
		}
	}

	/**
	 * `agent.get` on the dispatched agent. `undefined` = herdr unreachable (leave
	 * everything for the next refresh). Any other failure (e.g. the agent just
	 * vanished) must not swallow the settle, so it reads as "not working".
	 */
	async function verify(rec: DispatchRecord): Promise<{ working: boolean } | undefined> {
		try {
			return { working: (await client.getAgent(rec.agent)).agent_status === "working" };
		} catch (err) {
			return err instanceof HerdrUnavailableError ? undefined : { working: false };
		}
	}

	async function settle(rec: DispatchRecord, state: AgentStatus): Promise<void> {
		const notes: string[] = [];
		const output = await readSettleOutput(rec);
		if (!rec.keepOpen) {
			try {
				await closeTopology(client, rec);
				registry.markClosed(rec.agent);
			} catch (err) {
				notes.push(`⚠ close de ${rec.topology} ${rec.targetId} falló: ${withoutPrefix(err)} — el despacho sigue vivo: ciérralo con herdr_close`);
			}
		} else {
			notes.push(KEEP_OPEN_NOTE);
		}
		deps.emit({ kind: "settled", agent: rec.agent, state, keepOpen: rec.keepOpen, content: settledNotice(rec.agent, state, { output, notes }) });
		void deps.onWatchedChanged?.();
	}

	async function readSettleOutput(rec: DispatchRecord): Promise<string> {
		const rawLines = rawWindowFor(settleLines);
		try {
			const read = await readWithWorkingFallback(client, { rawLines, paneId: rec.paneId }, () => client.readAgent(rec.agent, { rawLines }));
			const kept = lastCleanLines(read.text, settleLines);
			return kept.length === 0 ? NO_OUTPUT : kept.join("\n");
		} catch (err) {
			if (err instanceof HerdrUnavailableError) return NO_OUTPUT;
			return unreadableOutput(withoutPrefix(err));
		}
	}

	async function close(name: string): Promise<CloseOutcome> {
		const rec = registry.get(name);
		if (!rec) return { name, outcome: "unknown", live: registry.live().map((r) => r.agent) };
		if (rec.status === "closed") return { name, outcome: "already-closed" };
		try {
			await closeTopology(client, rec);
		} catch (err) {
			return { name, outcome: "close-failed", error: withoutPrefix(err) };
		}
		registry.markClosed(name);
		last.delete(rec.paneId);
		void deps.onWatchedChanged?.();
		return { name, outcome: "closed", topology: rec.topology, targetId: rec.targetId };
	}

	async function closeAll(): Promise<CloseOutcome[]> {
		const outcomes: CloseOutcome[] = [];
		for (const rec of registry.live()) {
			try {
				outcomes.push(await close(rec.agent));
			} catch (err) {
				outcomes.push({ name: rec.agent, outcome: "close-failed", error: withoutPrefix(err) });
			}
		}
		return outcomes;
	}

	return {
		register,
		invalidate,
		close,
		closeAll,
		reconcile,
		watchedPaneIds,
	};
}
