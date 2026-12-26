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
 *   - a failure never eats a notification: it travels as a note in the event;
 *   - a dispatch with a worktree (#38, spec §5.4) is cleaned up before it is closed, and
 *     never forced: a dirty or unmerged worktree stays, and the event says why. Its removal
 *     closes the workspace with it — then there is nothing left to close.
 *
 * Watchers (#35, spec §6.3) ride the same engine: a watch is a pane in `last`
 * plus an entry in the watch list, so the same diff yields its `blocked`,
 * `settled` and `gone`. They never close anything: a settle notifies and, unless
 * `keep`, ends the watch; a pane that vanishes ends it too.
 *
 * Resume (#36, spec §6.1): the registry is rebuilt from the session before the
 * feed starts; `reconcile` then takes ONE snapshot and, for every live record,
 * either watches the agent again where it is now or — the agent is gone from
 * herdr — closes the record without a close call (there is nothing left to
 * close), running its pending worktree cleanup exactly once.
 *
 * Messaging (#40, spec §7) rides the same transitions. Messages herdr could not
 * type (a blocked or launching receiver) wait in a queue per pane, and the pane
 * is followed like any other — by the queue itself, even once nothing else
 * watches it — until its next `idle|working|done` types them, in order, or the
 * pane vanishes and they are dropped, which is said. An `interrupt: true`
 * arms a grace: a settle inside it means the abort ended the turn without the
 * queued message (ruling D-a: a receiver then VERIFIED idle|done gets an
 * `enter`, which submits the message as a new turn; otherwise `interrupted`,
 * nothing closes), a new `working` — or a settle that verification finds
 * still working — means the receiver took it.
 */
import { readWithWorkingFallback, type HerdrClient } from "../client/herdr.ts";
import { closeTopology, targetAlreadyGone } from "../client/topology.ts";
import { HerdrMethodError, HerdrUnavailableError, withoutPrefix } from "../errors.ts";
import type { AgentInfo, AgentStatus } from "../herdr-types.ts";
import { lastCleanLines, rawWindowFor, READ_DEFAULT_LINES } from "../readclean.ts";
import { type CloseOutcome, type DispatchRecord, DispatchRegistry } from "./registry.ts";
import { blockedNotice, droppedNotice, goneNotice, interruptResumedNotice, interruptedNotice, KEEP_OPEN_NOTE, NO_OUTPUT, queuedDeliveredNotice, settledNotice, unreadableOutput, watchBlockedNotice, WATCH_KEEP_NOTE, watchGoneNotice, watchInterruptedNotice, watchInterruptResumedNotice } from "./notify.ts";
import { diffSnapshot, isSettleCandidate, type LastStatus, type Transition } from "./transitions.ts";
import { type Watch, watchHeader, WatchList } from "./watch.ts";
import { guardedCleanup, type WorktreeCleanup } from "./worktree.ts";
import { MessageQueue, type PendingMessage, type QueuedMessage } from "./queue.ts";

export type DispatchNotification =
	| { kind: "settled"; agent: string; state: AgentStatus; keepOpen: boolean; content: string }
	| { kind: "blocked"; agent: string; content: string }
	| { kind: "gone"; agent: string; content: string }
	/** #40: an `interrupt: true` aborted the turn and it settled WITHOUT resuming the queued message; the dispatch stays live. */
	| { kind: "interrupted"; agent: string; content: string };

/** A watcher's notification (#35): the same kinds, addressed by its label; nothing of a dispatch's. */
export type WatchNotification = { kind: "settled"; watch: Watch; state: AgentStatus; content: string } | { kind: "blocked" | "gone" | "interrupted"; watch: Watch; content: string };

/** #40: a receiver that kept queued messages vanished — they are lost, and that is said. */
export type DroppedNotification = { kind: "dropped"; agent: string; count: number; content: string };

/** Every notification the lifecycle emits: a dispatch's, a watcher's, or the loss of queued messages. */
export type LifecycleNotification = DispatchNotification | WatchNotification | DroppedNotification;

/**
 * How long an interrupted receiver has to show a new `working` before its settle counts as
 * `interrupted` (#40, spec §7). The abort itself settles in well under a second (verified live);
 * herdr's own `--wait` allows 5000 ms to observe `working` after a prompt.
 */
export const INTERRUPT_GRACE_MS = 5_000;

/** herdr's codes for "this prompt was not typed": the message stays in the queue. */
const NOT_FREE = new Set(["agent_blocked", "agent_not_ready"]);

/** What became of a receiver's queued messages when delivery was tried. */
export interface QueuedDelivery {
	/** Typed into the receiver's pane, in order. */
	delivered: QueuedMessage[];
	/** Still waiting: herdr refused the first of them (`agent_blocked`, `agent_not_ready`) or could not be reached. */
	stayed: QueuedMessage[];
}

/** What one `reconcile` did to the live records it found. */
export interface ReconcileReport {
	/** Still watched when the reconcile is over, with the status herdr reports right now (it is the baseline). */
	rewatched: { agent: string; status: AgentStatus }[];
	/** Found `done` — it settled while this session was not running — and settled now, like any settle. */
	settled: { agent: string; state: AgentStatus }[];
	/** Closed here: the agent is gone from herdr. Nothing was closed by call. `notes`: what became of its worktree. */
	absent: { agent: string; notes: string[] }[];
}

export interface LifecycleDeps {
	client: HerdrClient;
	registry: DispatchRegistry;
	/** Every notification is a turn-triggering message in pi (index.ts decides how). */
	emit: (notification: LifecycleNotification) => void;
	/** A refresh failed for a reason other than "herdr is gone" — reported, never thrown. */
	onError?: (err: unknown) => void;
	/** Settle output: clean lines of the agent's last turn. */
	settleLines?: number;
	/** The watched set changed (a dispatch registered, closed or gone; a watch added or ended): the caller refreshes its subscription — one call per change of the whole set. */
	onWatchedChanged?: () => void | Promise<void>;
	/**
	 * Conservative worktree cleanup of a dispatch (spec §5.4, #38): what became of its worktree,
	 * in the notes (removed, kept because dirty / unmerged, …). Called when the dispatch ends
	 * without `keepOpen` — settle, gone, `herdr_close`, `closeAll`, and a resume that finds the
	 * agent gone — before anything is closed; `removed` means the workspace went with it.
	 */
	cleanupWorktree?: (record: DispatchRecord) => Promise<WorktreeCleanup>;
	/** Messages waiting for a receiver that could not take them (#40); default: an empty in-memory queue. */
	queue?: MessageQueue;
	/** Turn-less notices (a queued message was delivered): shown to the user, never a turn. */
	onNotice?: (content: string) => void;
	/** The clock of the interrupt grace (#40); tests inject it. */
	now?: () => number;
	/** The interrupt grace (#40); tests shorten it. */
	interruptGraceMs?: number;
	/** This session's own pane (#40, ruling D-a): the automatic `enter` of an interrupt never goes to it. */
	ownPaneId?: string;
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
	/**
	 * Closes everything live; one failure never stops the rest, never throws. WHEN is the caller's
	 * call: `session_shutdown` uses it for `quit` and `new` only — on `reload` / `resume` / `fork`
	 * the dispatches stay live for the next start to reconcile (index.ts, ruling D3).
	 */
	closeAll(): Promise<CloseOutcome[]>;
	/**
	 * `session_start` with live records restored (spec §6.1): one snapshot, then each live
	 * record is settled (it is already `done`), watched again where its agent is now, or closed
	 * because the agent is gone. Rejects when the snapshot cannot be read: nothing was decided.
	 */
	reconcile(): Promise<ReconcileReport>;
	/** Panes with a live dispatch or a watch (the per-pane status subscriptions). */
	watchedPaneIds(): string[];
	/** `herdr_watch` (#35), one target: same baseline as a dispatch — and an agent already blocked notifies at once. */
	watch(input: WatchInput): Promise<void>;
	/**
	 * `herdr_watch` with several targets: every watch is added first — ONE change of the subscription
	 * set — and then the agents already blocked get their notice.
	 */
	watchAll(inputs: WatchInput[]): Promise<void>;
	/** `herdr_unwatch` (#35): ends the watch on that agent name or pane_id; resolves with the watch that ended. */
	unwatch(target: string): Watch | undefined;
	/** `session_shutdown` (#35): watchers are memory only — released, nothing to close. */
	unwatchAll(): Watch[];
	/** The watches, in the order they were added (herdr_status marks them). */
	watches(): Watch[];
	/**
	 * `herdr_send` to a receiver that could not take the message (#40): it waits in the queue until the
	 * receiver's next `idle|working|done` (watched from now on: delivery rides its transitions) — or the
	 * next call that finds it free (`deliverQueued`). `status` is the state herdr just verified.
	 */
	queue(input: { message: PendingMessage; status: AgentStatus }): void;
	/**
	 * The receiver of an `interrupt: true` (#40): its next settle counts as `interrupted` unless a new
	 * `working` shows up within the grace. Armed only when this session watches the pane (a dispatch
	 * or a watch) — otherwise no event would ever come of it; the caller says so.
	 */
	armInterrupt(paneId: string): boolean;
	/** Whether a dispatch or a watch of this session watches that pane. */
	isWatched(paneId: string): boolean;
	/**
	 * Delivers what waits for that receiver, in order, while herdr accepts the prompts (#40): the
	 * tool calls that just found it free use it, so a receiver nobody watches gets its queue too.
	 */
	deliverQueued(paneId: string): Promise<QueuedDelivery>;
}

export interface WatchInput {
	watch: Watch;
	/** The agent's status in the snapshot the watch was decided on: the pane's first `last` status. */
	initial: AgentStatus;
}

export function createLifecycle(deps: LifecycleDeps): DispatchLifecycle {
	const { client, registry } = deps;
	const queue = deps.queue ?? new MessageQueue();
	const now = deps.now ?? Date.now;
	const graceMs = deps.interruptGraceMs ?? INTERRUPT_GRACE_MS;
	const ownPaneId = deps.ownPaneId;
	/** Panes with an interrupt grace armed (#40): when it ends. */
	const graces = new Map<string, number>();
	const last: LastStatus = new Map();
	const watches = new WatchList();
	const settleLines = deps.settleLines ?? READ_DEFAULT_LINES;
	/** No worktree, or no cleanup wired: nothing was removed and there is nothing to say. */
	const nothingToClean: WorktreeCleanup = { removed: false, notes: [] };
	let cycle: Promise<void> | undefined;
	let dirty = false;

	/** Panes this session follows: live dispatches, watches, and receivers with queued messages (#40). */
	function watchedPaneIds(): string[] {
		return [...registry.live().map((r) => r.paneId), ...watches.all().map((w) => w.paneId), ...queue.panes()];
	}

	function isWatched(paneId: string): boolean {
		return watches.get(paneId) !== undefined || registry.byPane(paneId).length > 0;
	}

	/** A message the receiver could not take (#40): queued, the pane watched from its verified status. */
	function queueMessage(input: { message: PendingMessage; status: AgentStatus }): void {
		const { message, status } = input;
		queue.add({ ...message, queuedAt: now() });
		if (!last.has(message.paneId)) last.set(message.paneId, status);
		void deps.onWatchedChanged?.();
	}

	function armInterrupt(paneId: string): boolean {
		if (!isWatched(paneId)) return false;
		graces.set(paneId, now() + graceMs);
		return true;
	}

	/**
	 * What waited for that pane is typed now, in order, until herdr refuses one: `agent_blocked` /
	 * `agent_not_ready` keep the rest queued (the receiver is not free after all), any other refusal
	 * means there is no receiver to wait for (the messages are dropped, and it is said). A herdr that
	 * cannot be reached keeps everything for the next try.
	 */
	async function deliverQueued(paneId: string): Promise<QueuedDelivery> {
		const waiting = queue.take(paneId);
		if (waiting.length === 0) return { delivered: [], stayed: [] };
		const delivered: QueuedMessage[] = [];
		const stayed: QueuedMessage[] = [];
		/**
		 * The refusal that stopped the delivery, if any. A wire timeout of the prompt (`HerdrToolsError`, not a method
		 * error) re-queues a message herdr may have typed after all: the next delivery types it again, and the receiver
		 * can get it twice — accepted, since dropping a message on a guess is worse.
		 */
		let stopped: { err: unknown } | undefined;
		for (const message of waiting) {
			try {
				await client.promptAgent({ target: message.target, text: message.text });
				delivered.push(message);
			} catch (err) {
				stayed.push(...waiting.slice(delivered.length));
				stopped = { err };
				break;
			}
		}
		const rest = waiting.length - delivered.length;
		if (stopped !== undefined) {
			const err: unknown = stopped.err;
			if (err instanceof HerdrMethodError && !NOT_FREE.has(err.code)) {
				// No receiver behind the target any more (agent gone, pane closed by hand): nothing will ever take them.
				stayed.length = 0;
				deps.emit({ kind: "dropped", agent: waiting[0].label, count: rest, content: droppedNotice(waiting[0].label, rest, withoutPrefix(err)) });
			} else if (!(err instanceof HerdrUnavailableError)) {
				deps.onError?.(err);
			}
		}
		queue.putBack(paneId, stayed);
		if (delivered.length > 0) deps.onNotice?.(queuedDeliveredNotice(delivered[0].label, delivered.map((m) => m.reason)));
		if (queue.pending(paneId).length === 0) void deps.onWatchedChanged?.();
		return { delivered, stayed };
	}

	function register({ record, initial }: RegisterInput): void {
		registry.add({ ...record, status: "live" });
		takeBaseline(record.paneId, record.agent, initial, { notifyBlocked: true });
	}

	/** The baseline of a watched pane: what herdr reports now is where transitions are counted from. */
	function takeBaseline(paneId: string, agent: string, initial: AgentInfo, opts: { notifyBlocked: boolean }): void {
		last.set(paneId, initial.agent_status);
		if (opts.notifyBlocked && initial.agent_status === "blocked") deps.emit({ kind: "blocked", agent, content: blockedNotice(agent) });
		void deps.onWatchedChanged?.();
	}

	async function reconcile(): Promise<ReconcileReport> {
		const snapshot = await client.snapshot();
		const report: ReconcileReport = { rewatched: [], settled: [], absent: [] };
		for (const rec of registry.live()) {
			// Already watched in this runtime (its pane has a baseline): a second reconcile changes nothing.
			if (last.has(rec.paneId)) continue;
			const agent = snapshot.agents.find((a) => a.name === rec.agent);
			if (!agent) {
				// Gone from herdr: the pane is not there to close. The record closes in the same pass,
				// so the cleanup runs once — a failed one is a note, never a reason to stay live.
				const cleanup = await cleanupWorktreeOf(rec);
				registry.markClosed(rec.agent);
				report.absent.push({ agent: rec.agent, notes: cleanup.notes });
				continue;
			}
			const where = registry.relocate(rec.agent, { paneId: agent.pane_id, tabId: agent.tab_id, workspaceId: agent.workspace_id }) ?? rec;
			if (agent.agent_status === "done") {
				// `done` = settled now; `working` = not settled (unverifiable, or working after all): the feed settles it on its next read.
				const baselined = await settleOnReturn(where);
				if (baselined === "done") report.settled.push({ agent: where.agent, state: "done" });
				// Still live afterwards (kept open, a failed close, working after all): watched, on that baseline.
				if (registry.get(where.agent)?.status === "live") report.rewatched.push({ agent: where.agent, status: baselined });
				continue;
			}
			// `blocked` gets the blocked notice of the normal flow; `working` and `idle` are just the baseline.
			takeBaseline(where.paneId, where.agent, agent, { notifyBlocked: true });
			report.rewatched.push({ agent: where.agent, status: agent.agent_status });
		}
		return report;
	}

	/**
	 * Found `done` when the session comes back (ruling on #36): the settle this session never
	 * saw, delivered now by the rules of `handle` — verified first when it will close something.
	 * Not settled, and re-armed on `working` (the feed's next read settles it), when herdr cannot
	 * verify it or the agent is working after all. Resolves with the baseline taken.
	 */
	async function settleOnReturn(rec: DispatchRecord): Promise<"done" | "working"> {
		if (!rec.keepOpen) {
			const verified = await verify(rec.agent);
			if (verified?.working !== false) {
				last.set(rec.paneId, "working");
				return "working";
			}
		}
		last.set(rec.paneId, "done");
		await settle(rec, "done");
		return "done";
	}

	/** The record's worktree cleanup; never throws — a failure is a note, the dispatch still closes. */
	async function cleanupWorktreeOf(rec: DispatchRecord): Promise<WorktreeCleanup> {
		if (!rec.worktree || !deps.cleanupWorktree) return nothingToClean;
		return guardedCleanup(rec, deps.cleanupWorktree);
	}

	async function watchAll(inputs: WatchInput[]): Promise<void> {
		for (const { watch, initial } of inputs) {
			watches.add(watch);
			last.set(watch.paneId, initial);
		}
		// One signal for the whole call: each one is a resubscription (a new connection to herdr).
		if (inputs.length > 0) void deps.onWatchedChanged?.();
		// Like a dispatch registered blocked: the notice is the point of watching, so it is not held back.
		for (const { watch, initial } of inputs) {
			if (initial === "blocked") await notifyWatchBlocked(watch);
		}
	}

	const watch = (input: WatchInput): Promise<void> => watchAll([input]);

	/** Whether `watch` is still the watch on its pane: an `unwatch` (or a re-watch) during an in-flight settle makes it stale. */
	function isCurrent(watch: Watch): boolean {
		return watches.get(watch.paneId) === watch;
	}

	/** Ends a watch: its baseline goes with it — unless messages still wait for the pane, which keeps following it through its queue — the subscription set shrinks (signalled unless the caller does it once for many). */
	function removeWatch(watch: Watch, signal = true): void {
		watches.remove(watch.paneId);
		if (queue.pending(watch.paneId).length === 0) last.delete(watch.paneId);
		graces.delete(watch.paneId);
		if (signal) void deps.onWatchedChanged?.();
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
		// Watched: panes with a status baseline, live records without one (a rollback whose
		// close failed: orphans `herdr_close` must still be able to close — only a
		// vanished pane ends them, a bare pane (agent absent) is not "gone" for them),
		// and the receivers whose queue keeps them followed (#40: the pane may have
		// nothing else watching it — its dispatch closed, its watch ended).
		const orphans = registry.live().map((r) => r.paneId).filter((id) => !last.has(id));
		const transitions = diffSnapshot(last, snapshot, new Set([...last.keys(), ...orphans, ...queue.panes()]));
		for (const transition of transitions) {
			if (orphans.includes(transition.paneId) && !(transition.kind === "gone" && transition.reason === "pane cerrado")) continue;
			await handle(transition);
		}
	}

	/**
	 * One transition of a followed pane. Order of what may apply: a pane that vanished (its queued
	 * messages are lost), the grace of an interrupt (#40: a settle inside it is `interrupted` — or the
	 * automatic `enter` of ruling D-a —, a new `working` cancels it), a settle, then the queue (#40:
	 * `idle|working|done` takes what waited) and `blocked`.
	 */
	async function handle(transition: Transition): Promise<void> {
		const records = registry.byPane(transition.paneId);
		// A pane is never both (herdr_watch refuses own dispatches): one of the two is empty.
		const watch = watches.get(transition.paneId);
		const waiting = queue.pending(transition.paneId);
		if (records.length === 0 && !watch && waiting.length === 0) {
			last.delete(transition.paneId);
			return;
		}
		if (transition.kind === "gone") {
			last.delete(transition.paneId);
			graces.delete(transition.paneId);
			const lost = queue.take(transition.paneId);
			if (lost.length > 0) deps.emit({ kind: "dropped", agent: lost[0].label, count: lost.length, content: droppedNotice(lost[0].label, lost.length, transition.reason) });
			for (const rec of records) {
				// No close (the pane is gone), but its worktree is still on disk: cleaned up conservatively.
				const cleanup = await cleanupWorktreeOf(rec);
				registry.markClosed(rec.agent);
				deps.emit({ kind: "gone", agent: rec.agent, content: goneNotice(rec.agent, transition.reason, cleanup.notes) });
			}
			if (watch) {
				deps.emit({ kind: "gone", watch, content: watchGoneNotice(watchHeader(watch), transition.reason) });
				removeWatch(watch);
			}
			void deps.onWatchedChanged?.();
			return;
		}
		const to = transition.to;
		// The grace of an `interrupt: true` (#40): a new `working`, or the grace running out, cancels it — the
		// receiver took the queued message, or it is too late to say otherwise; a settle inside it means the abort
		// ended the turn without it.
		const grace = graces.get(transition.paneId);
		if (grace !== undefined && (to === "working" || now() >= grace)) graces.delete(transition.paneId);
		const inGrace = grace !== undefined && to !== "working" && now() < grace;
		// Anti-blip (spec §6.3): a settle that closes something, that a watch would report, or that
		// an interrupt's grace must judge, is verified first. Verified through the pane's agent: a
		// dispatch's name, else the watched agent's (its pane when unnamed).
		const settling = isSettleCandidate(transition);
		const target = records[0]?.agent ?? watch?.agent ?? transition.paneId;
		if (inGrace || (settling && (records.some((r) => !r.keepOpen) || watch))) {
			const verified = await verify(target);
			if (verified === undefined) return; // herdr unreachable: leave `last` as is, the next refresh retries
			// Unwatched or re-watched while herdr answered: that baseline is no longer this watch's to write
			// (a stale `last` would make the new watch miss the settle of the turn it was born in).
			if (watch && !isCurrent(watch)) return;
			if (verified.working) {
				last.set(transition.paneId, "working");
				// Inside a grace this is the receiver working again: the queued round was taken (an abort that
				// settles never reads as working), so no later settle of this turn is an `interrupted`.
				graces.delete(transition.paneId);
				return;
			}
			last.set(transition.paneId, to);
			if (inGrace) {
				// #40: the abort settled the turn and the queued message was not taken. Nothing closes: the
				// dispatch stays live for its next turn, the watch stays too.
				const resumed = await resumeInterrupted(transition.paneId, target, verified);
				for (const rec of records) deps.emit({ kind: "interrupted", agent: rec.agent, content: resumed === true ? interruptResumedNotice(rec.agent) : interruptedNotice(rec.agent, resumed.why) });
				if (watch) deps.emit({ kind: "interrupted", watch, content: resumed === true ? watchInterruptResumedNotice(watchHeader(watch)) : watchInterruptedNotice(watchHeader(watch), resumed.why) });
				// The grace is spent with its notice: nothing later on that pane is judged by it (the `enter`'s turn counts from its own `working`).
				graces.delete(transition.paneId);
				return;
			}
		} else {
			last.set(transition.paneId, to);
		}
		if (settling) {
			for (const rec of records) await settle(rec, to);
			if (watch) await settleWatch(watch, to);
		}
		// The queue (#40) goes after the settle: the settled output is the turn that ended. Every state that takes
		// a prompt delivers (ruling: `done` too — the human refused the receiver's tool and it settled blocked → done).
		if (to === "idle" || to === "working" || to === "done") await deliverQueued(transition.paneId);
		if (to === "blocked") {
			for (const rec of records) deps.emit({ kind: "blocked", agent: rec.agent, content: blockedNotice(rec.agent) });
			if (watch) await notifyWatchBlocked(watch);
			return;
		}
	}

	/** A watcher's `blocked` (#35): notified with its last lines, never closed, still watched (unless unwatched meanwhile). */
	async function notifyWatchBlocked(watch: Watch): Promise<void> {
		const output = await readSettleOutput(watch.agent ?? watch.paneId, watch.paneId);
		if (!isCurrent(watch)) return;
		deps.emit({ kind: "blocked", watch, content: watchBlockedNotice(watchHeader(watch), output) });
	}

	/** What `agent.get` said of the agent when verified: `agent` is absent when herdr refused (it just vanished), which reads as "not working". */
	interface Verification {
		working: boolean;
		agent: AgentInfo | undefined;
	}

	/**
	 * `agent.get` on the agent. `undefined` = herdr unreachable (leave everything for
	 * the next refresh). Any other failure (e.g. the agent just vanished) must not
	 * swallow the settle, so it reads as "not working".
	 */
	async function verify(target: string): Promise<Verification | undefined> {
		try {
			const agent = await client.getAgent(target);
			return { working: agent.agent_status === "working", agent };
		} catch (err) {
			return err instanceof HerdrUnavailableError ? undefined : { working: false, agent: undefined };
		}
	}

	/**
	 * #40, ruling D-a (pi 1.12, verified live): the `esc` aborts the turn and the message typed before it stays in
	 * the receiver's EDITOR, unsent — an `enter` submits it as a new turn, whose settle arrives like any other.
	 * Only to a receiver VERIFIED `idle|done` that is not this session's own pane: one that is blocked, still
	 * launching, unverifiable, or an `enter` herdr refuses keeps the honest `interrupted`, saying why.
	 */
	async function resumeInterrupted(paneId: string, target: string, verified: Verification): Promise<true | { why: string }> {
		const { agent } = verified;
		if (paneId === ownPaneId) return { why: ": es el panel propio de esta sesión" };
		if (!agent) return { why: ": no se pudo verificar su estado tras el abort" };
		if (agent.agent_status === "blocked") return { why: ": el receptor está blocked (espera aprobación o input de un humano)" };
		if (agent.agent_status !== "idle" && agent.agent_status !== "done") return { why: `: el receptor está ${agent.agent_status}` };
		if (agent.launch_pending === true || agent.interactive_ready === false) return { why: ": el receptor está arrancando (aún no acepta input)" };
		try {
			await client.sendAgentKeys(target, ["enter"]);
			return true;
		} catch (err) {
			return { why: ` (${withoutPrefix(err)})` };
		}
	}

	async function settle(rec: DispatchRecord, state: AgentStatus): Promise<void> {
		const notes: string[] = [];
		const output = await readSettleOutput(rec.agent, rec.paneId);
		if (!rec.keepOpen) {
			const end = await endDispatch(rec);
			notes.push(...end.notes);
			if (end.closeError) notes.push(`⚠ close de ${rec.topology} ${rec.targetId} falló: ${end.closeError} — el despacho sigue vivo: ciérralo con herdr_close`);
		} else {
			notes.push(KEEP_OPEN_NOTE);
		}
		deps.emit({ kind: "settled", agent: rec.agent, state, keepOpen: rec.keepOpen, content: settledNotice(rec.agent, state, { output, notes }) });
		void deps.onWatchedChanged?.();
	}

	/**
	 * A watcher's settle (#35): the notification, then the watch ends unless `keep`. Nothing is ever closed.
	 * A watch that was unwatched (or replaced) while its output was being read gets nothing: after
	 * `herdr_unwatch` not one more notice of that pane, and a stale watch never removes its successor.
	 */
	async function settleWatch(watch: Watch, state: AgentStatus): Promise<void> {
		const output = await readSettleOutput(watch.agent ?? watch.paneId, watch.paneId);
		if (!isCurrent(watch)) return;
		deps.emit({ kind: "settled", watch, state, content: settledNotice(watchHeader(watch), state, { output, notes: watch.keep ? [WATCH_KEEP_NOTE] : [] }) });
		if (!watch.keep) removeWatch(watch);
	}

	async function readSettleOutput(target: string, paneId: string): Promise<string> {
		const rawLines = rawWindowFor(settleLines);
		try {
			const read = await readWithWorkingFallback(client, { rawLines, paneId }, () => client.readAgent(target, { rawLines }));
			const kept = lastCleanLines(read.text, settleLines);
			return kept.length === 0 ? NO_OUTPUT : kept.join("\n");
		} catch (err) {
			if (err instanceof HerdrUnavailableError) return NO_OUTPUT;
			return unreadableOutput(withoutPrefix(err));
		}
	}

	/** How ending a dispatch went: the notes either way; `closeError` only when its topology stayed open (it then stays live). */
	interface DispatchEnd {
		notes: string[];
		closeError?: string;
	}

	/** The ending in flight per dispatch (`taskId` is unique to one dispatch): a second caller joins it, never repeats its cleanup. */
	const endings = new Map<string, Promise<DispatchEnd>>();

	/**
	 * Ends a live dispatch that is not `keepOpen`: its worktree first (kept or removed, never
	 * forced), then its topology — skipped when the removal already closed the workspace, and
	 * moot when herdr no longer knows it (closed by hand). A failed close leaves it live and is
	 * said (`closeError`), never thrown: what became of the worktree travels with it either way.
	 *
	 * One ending at a time per dispatch: `herdr_close`, `closeAll` and a settle can land on the
	 * same record together, and a second cleanup would run git on a worktree the first one just
	 * removed — and note it as "conservado: no se pudo leer su estado". Overlapping callers get
	 * the same outcome; once it settled the memo goes (a close that failed stays retryable).
	 */
	function endDispatch(rec: DispatchRecord): Promise<DispatchEnd> {
		const inFlight = endings.get(rec.taskId);
		if (inFlight) return inFlight;
		const end = endDispatchOnce(rec).finally(() => {
			endings.delete(rec.taskId);
		});
		endings.set(rec.taskId, end);
		return end;
	}

	async function endDispatchOnce(rec: DispatchRecord): Promise<DispatchEnd> {
		const cleanup = await cleanupWorktreeOf(rec);
		const notes = [...cleanup.notes];
		if (!cleanup.removed) {
			try {
				await closeTopology(client, rec);
			} catch (err) {
				if (!targetAlreadyGone(err)) return { notes, closeError: withoutPrefix(err) };
				notes.push(`${rec.topology} ${rec.targetId} ya no existe en herdr (¿cerrado a mano?)`);
			}
		}
		registry.markClosed(rec.agent);
		return { notes };
	}

	async function close(name: string): Promise<CloseOutcome> {
		const rec = registry.get(name);
		if (!rec) return { name, outcome: "unknown", live: registry.live().map((r) => r.agent) };
		if (rec.status === "closed") return { name, outcome: "already-closed" };
		const end = await endDispatch(rec);
		if (end.closeError) return { name, outcome: "close-failed", error: end.closeError, ...(end.notes.length > 0 ? { notes: end.notes } : {}) };
		// The pane stops being followed — unless messages still wait for it: the queue keeps it, and its vanishing is said.
		if (queue.pending(rec.paneId).length === 0) last.delete(rec.paneId);
		graces.delete(rec.paneId);
		void deps.onWatchedChanged?.();
		return { name, outcome: "closed", topology: rec.topology, targetId: rec.targetId, ...(end.notes.length > 0 ? { notes: end.notes } : {}) };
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
		watch,
		watchAll,
		invalidate,
		close,
		closeAll,
		reconcile,
		watchedPaneIds,
		unwatch(target: string): Watch | undefined {
			const watch = watches.find(target);
			if (watch) removeWatch(watch);
			return watch;
		},
		unwatchAll(): Watch[] {
			const all = watches.all();
			for (const watch of all) removeWatch(watch, false);
			if (all.length > 0) void deps.onWatchedChanged?.(); // one resubscription for the whole call
			return all;
		},
		watches: () => watches.all(),
		queue: queueMessage,
		armInterrupt,
		isWatched,
		deliverQueued,
	};
}
