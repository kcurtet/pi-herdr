/**
 * The "feed is quiet" harness of the rigs that drive a real `createInvalidationFeed` against the fake herdr (#43):
 * `settled()` replaces the fixed 15 ms sleep with a condition.
 *
 * Every signal that will reach the feed — a change made to the fake, a handshake of a (re)subscription — is marked
 * with the invalidation count of that moment. The feed debounces: once the count passes the LAST mark, the timer that
 * signal started or joined has fired and nothing newer is pending — the feed is quiet. `settled()` waits for exactly
 * that, then drains the snapshot re-reads those signals asked for.
 */
import { socketEventTransport, type EventTransport } from "../src/transport/events.ts";
import type { FakeHerdr } from "./fake-herdr.ts";

export interface FeedTracker {
	/** Hand to `createClient({ events })`: the real transport, with every handshake marked. */
	events: EventTransport;
	/** Wraps the feed's `onInvalidate`: counts each debounced signal and keeps its re-read for `settled()`. */
	onInvalidate(invalidate: () => Promise<void>): () => Promise<void>;
	/** True once every signal marked so far has passed through the debounce. */
	quiet(): boolean;
	/** Waits until the feed is quiet, then awaits the pending re-read(s); a handshake that lands during the drain is awaited too. */
	settled(): Promise<void>;
}

/** Polls `check` every 10 ms until it holds (≤ 2 s): an observable condition, never a fixed sleep. */
export async function waitUntil(check: () => boolean, what = "condition"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

export function trackFeed(server: FakeHerdr): FeedTracker {
	let invalidations = 0;
	let lastMark = 0;
	const mark = () => void (lastMark = invalidations);
	const quiet = () => invalidations > lastMark;
	/** Marks every change the test makes through the fake, whatever its signature. */
	const marking =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		(...args: A): R => {
			mark();
			return fn(...args);
		};
	server.setStatus = marking(server.setStatus);
	server.removePane = marking(server.removePane);
	server.removeAgent = marking(server.removeAgent);
	server.emitEvent = marking(server.emitEvent);
	server.dropSubscriptions = marking(server.dropSubscriptions);
	server.loseEvents = marking(server.loseEvents);
	const realEvents = socketEventTransport({ socketPath: server.socketPath });
	const events: EventTransport = {
		open(opts) {
			const conn = realEvents.open(opts);
			// Registered BEFORE the feed registers its own reaction on the same `conn.started` (src/state/feed.ts), so it
			// runs first: the mark precedes the `subscription_started` signal the feed then debounces.
			conn.started.then(mark, () => {});
			return conn;
		},
	};
	/** The last snapshot re-read the feed asked for (and everything it triggered), awaited by `settled()`. */
	let pending: Promise<void> | undefined;
	return {
		events,
		quiet,
		onInvalidate: (invalidate) => () => {
			invalidations++;
			pending = invalidate();
			return pending;
		},
		async settled() {
			do {
				await waitUntil(quiet, "the debounced signal to become a snapshot read");
				while (pending) {
					const current = pending;
					pending = undefined;
					await current;
				}
			} while (!quiet());
		},
	};
}
