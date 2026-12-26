/**
 * The global subscription of a session (spec §6.2) as ONE invalidation feed.
 *
 * Every line herdr pushes means the same thing — "the snapshot may be stale" —
 * and nothing else: no decision is ever taken on an event's payload. The feed
 * debounces the signals and hands them to `onInvalidate`, which reads the
 * snapshot (src/lifecycle decides by diff).
 *
 * Connection model (verified live): `events.subscribe` cannot be changed on an
 * open connection and status changes are only subscribable per pane, so the
 * subscription set is rebuilt on every (re)connect and reconnected whenever it
 * changes (`refresh()` after a dispatch is registered or closed).
 *
 * A subscription that dies is reopened with a bounded backoff; a REJECTED handshake
 * (a watched pane vanished while disconnected: herdr rejects the whole request)
 * re-reads the snapshot FIRST — the lifecycle drops gone panes from the set — and
 * then retries with the same backoff, so a stale set never kills the feed. When
 * the attempts are exhausted the feed is `dead` and stays quiet — no retry loop
 * against a herdr that does not answer. Every successful tool call calls
 * `ensureRunning()` and the feed starts over. The attempts are also earned back
 * by a subscription that stays up (`STABLE_SUBSCRIPTION_MS`) — never by a bare
 * handshake, so a herdr that accepts and dies at once still runs out of attempts.
 */
import type { HerdrClient } from "../client/herdr.ts";
import type { Subscription } from "../herdr-types.ts";

/** Events arrive in bursts (one status change pushes several lines); one snapshot per burst. */
export const INVALIDATE_DEBOUNCE_MS = 50;

/** Reconnect backoff; after the last one the feed is dead until a tool call succeeds. */
export const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000];

/** A subscription that stays up this long proves herdr is back: the backoff starts over. */
export const STABLE_SUBSCRIPTION_MS = 30_000;

/** Global kinds: everything that can add, move or remove a pane (spec §6.2). */
export const GLOBAL_SUBSCRIPTIONS: Subscription[] = [
	{ type: "pane.created" },
	{ type: "pane.closed" },
	{ type: "pane.exited" },
	{ type: "tab.closed" },
	{ type: "workspace.closed" },
	{ type: "worktree.removed" },
];

/** Status changes exist only per pane (schema: `pane_id` required). */
export const STATUS_KIND = "pane.agent_status_changed";

export function statusSubscription(paneId: string): Subscription {
	return { type: STATUS_KIND, pane_id: paneId };
}

export type FeedState = "idle" | "connecting" | "subscribed" | "reconnecting" | "dead" | "stopped";

export interface FeedOptions {
	client: HerdrClient;
	/** The subscription set right now (global kinds + one status entry per watched pane). */
	subscriptions: () => Subscription[];
	/** Debounced signal: read the snapshot again. May return a promise (awaited by the handshake-rejection recovery). */
	onInvalidate: (signal: string) => void | Promise<void>;
	debounceMs?: number;
	reconnectDelaysMs?: number[];
	/** How long a subscription must stay up before the backoff is earned back. */
	stableMs?: number;
	/** A line herdr pushed that the protocol does not promise: reported, never acted upon. */
	onNotice?: (reason: string) => void;
	/** An `onInvalidate` that rejected (the snapshot re-read failed): reported, never swallowed. */
	onError?: (err: unknown) => void;
}

export interface InvalidationFeed {
	readonly state: FeedState;
	/** Subscribes now (no-op if already subscribed with the same set). Resolves on `subscription_started`. */
	start(): Promise<void>;
	/** The subscription set may have changed: reconnects if it did. */
	refresh(): void;
	/**
	 * After a successful tool call (herdr just answered): a dead or idle feed starts over, one
	 * waiting out its backoff retries now; a subscribed or connecting one is left alone.
	 */
	ensureRunning(): Promise<void>;
	stop(): void;
}

interface Handshake {
	resolve: () => void;
	reject: (err: unknown) => void;
}

export function createInvalidationFeed(opts: FeedOptions): InvalidationFeed {
	const debounceMs = opts.debounceMs ?? INVALIDATE_DEBOUNCE_MS;
	const delays = opts.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
	const stableMs = opts.stableMs ?? STABLE_SUBSCRIPTION_MS;
	let state: FeedState = "idle";
	let current: { conn: ReturnType<HerdrClient["subscribe"]>; key: string } | undefined;
	let attempt = 0;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let stableTimer: ReturnType<typeof setTimeout> | undefined;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	/** A rejected handshake is being recovered (snapshot re-read in flight): `refresh()` must not open meanwhile. */
	let recovering = false;

	function onError(err: unknown): void {
		opts.onError?.(err);
	}

	function invalidate(signal: string): void {
		if (debounceTimer) return;
		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			void Promise.resolve().then(() => opts.onInvalidate(signal)).catch(onError);
		}, debounceMs);
	}

	function open(): Promise<void> {
		if (state === "stopped") return Promise.resolve();
		clearTimeout(reconnectTimer);
		reconnectTimer = undefined;
		const subs = opts.subscriptions();
		const key = JSON.stringify(subs);
		if (current && current.key === key && (state === "subscribed" || state === "connecting")) return current.conn.started;
		current?.conn.close();
		state = "connecting";
		const conn = opts.client.subscribe(subs, {
			onEvent: (event) => invalidate(event.event),
			onClosed: () => scheduleReconnect(),
			onNotice: (reason) => opts.onNotice?.(reason),
		});
		current = { conn, key };
		let handshake!: Handshake;
		const promise = new Promise<void>((resolve, reject) => {
			handshake = { resolve, reject };
		});
		// Superseded (the set changed while connecting): the newer connection carries the
		// outcome; this waiter must not hang, so it resolves without touching the state.
		conn.started.then(
			() => {
				if (current?.conn !== conn) return handshake.resolve();
				// Earned back by stability (cleared the moment the connection dies), not by this handshake.
				stableTimer ??= setTimeout(() => {
					attempt = 0;
					stableTimer = undefined;
				}, stableMs);
				state = "subscribed";
				// Whatever happened while disconnected is caught by a fresh read.
				invalidate("subscription_started");
				handshake.resolve();
			},
			(err: unknown) => {
				if (current?.conn !== conn) return handshake.resolve();
				handshake.reject(err);
				void resubscribeAfterRejection();
			},
		);
		return promise;
	}

	/**
	 * A rejected handshake may mean a stale set: a watched pane vanished while disconnected and
	 * herdr rejects the WHOLE request, so retrying the same set would fail until `dead`. The
	 * snapshot is re-read first (the lifecycle emits `gone` and drops the pane from the set), then
	 * the normal backoff applies — a rejection for any other reason still exhausts its attempts.
	 */
	async function resubscribeAfterRejection(): Promise<void> {
		recovering = true;
		current = undefined;
		state = "reconnecting";
		try {
			await opts.onInvalidate("handshake_rejected");
		} catch (err) {
			// Reported, not swallowed: the retry goes on with whatever set the re-read left behind.
			onError(err);
		} finally {
			recovering = false;
		}
		scheduleReconnect();
	}

	/** Bounded backoff; a herdr that never answers leaves the feed `dead`, not looping. */
	function scheduleReconnect(): void {
		if (state === "stopped" || reconnectTimer) return;
		clearTimeout(stableTimer);
		stableTimer = undefined;
		current = undefined;
		if (attempt >= delays.length) {
			state = "dead";
			return;
		}
		const delay = delays[attempt++];
		state = "reconnecting";
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined;
			void open().catch(() => {});
		}, delay);
	}

	return {
		get state() {
			return state;
		},
		start: () => open(),
		refresh() {
			if (state === "idle" || state === "dead" || state === "stopped" || recovering) return;
			if (current && current.key === JSON.stringify(opts.subscriptions())) return;
			void open().catch(() => {});
		},
		/**
		 * After a successful tool call: a dead or idle feed starts over; one waiting out its
		 * backoff retries now (herdr just answered); a subscribed/connecting one is left alone.
		 */
		async ensureRunning() {
			if (state === "dead" || state === "idle") attempt = 0;
			else if (state !== "reconnecting" || recovering) return;
			else {
				clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			}
			await open();
		},
		stop() {
			state = "stopped";
			clearTimeout(reconnectTimer);
			clearTimeout(stableTimer);
			clearTimeout(debounceTimer);
			reconnectTimer = undefined;
			stableTimer = undefined;
			debounceTimer = undefined;
			current?.conn.close();
			current = undefined;
		},
	};
}
