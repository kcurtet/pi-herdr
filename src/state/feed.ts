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
 * A subscription that dies is reopened with a bounded backoff; when the attempts
 * are exhausted the feed is `dead` and stays quiet — no retry loop against a
 * herdr that does not answer. The next successful tool call calls
 * `ensureRunning()` and the feed starts over.
 */
import type { HerdrClient } from "../client/herdr.ts";
import type { Subscription } from "../herdr-types.ts";

/** Events arrive in bursts (one status change pushes several lines); one snapshot per burst. */
export const INVALIDATE_DEBOUNCE_MS = 50;

/** Reconnect backoff; after the last one the feed is dead until a tool call succeeds. */
export const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000];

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
	/** Debounced signal: read the snapshot again. */
	onInvalidate: (signal: string) => void;
	debounceMs?: number;
	reconnectDelaysMs?: number[];
}

export interface InvalidationFeed {
	readonly state: FeedState;
	/** Subscribes now (no-op if already subscribed with the same set). Resolves on `subscription_started`. */
	start(): Promise<void>;
	/** The subscription set may have changed: reconnects if it did. */
	refresh(): void;
	/** After a successful tool call: a dead or idle feed starts over; an alive one is left alone. */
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
	let state: FeedState = "idle";
	let current: { conn: ReturnType<HerdrClient["subscribe"]>; key: string } | undefined;
	let attempt = 0;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;

	function invalidate(signal: string): void {
		if (debounceTimer) return;
		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			opts.onInvalidate(signal);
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
				attempt = 0;
				state = "subscribed";
				// Whatever happened while disconnected is caught by a fresh read.
				invalidate("subscription_started");
				handshake.resolve();
			},
			(err: unknown) => {
				if (current?.conn !== conn) return handshake.resolve();
				handshake.reject(err);
				scheduleReconnect();
			},
		);
		return promise;
	}

	/** Bounded backoff; a herdr that never answers leaves the feed `dead`, not looping. */
	function scheduleReconnect(): void {
		if (state === "stopped" || reconnectTimer) return;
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
			if (state === "idle" || state === "dead" || state === "stopped") return;
			if (current && current.key === JSON.stringify(opts.subscriptions())) return;
			void open().catch(() => {});
		},
		async ensureRunning() {
			if (state === "dead" || state === "idle") attempt = 0;
			if (state !== "dead" && state !== "idle") return;
			await open();
		},
		stop() {
			state = "stopped";
			clearTimeout(reconnectTimer);
			clearTimeout(debounceTimer);
			reconnectTimer = undefined;
			debounceTimer = undefined;
			current?.conn.close();
			current = undefined;
		},
	};
}
