/**
 * Long-lived connection for `events.subscribe` (spec §6.2): ONE connection per
 * subscription set, kept open for the whole session. This is the only other
 * wire shape besides `socket.ts` (one connection per request):
 *
 *   → {id, method:"events.subscribe", params:{subscriptions:[…]}}\n
 *   ← {id, result:{type:"subscription_started"}}\n   → `started` resolves
 *   ← {id, error:{code,message}}\n                   → `started` rejects (§10); herdr closes the connection
 *   ← {event, data}\n                               → `onEvent` (a signal, never acted upon)
 *
 * After a successful handshake, the connection ending (herdr restarted, socket
 * dropped) fires `onClosed` exactly once. Reconnecting is the caller's policy
 * (src/state): this module only reports. A line the protocol does not promise
 * (not JSON, unknown shape) fails the handshake if it comes first; after it,
 * the line is skipped and reported through `onNotice` — one weird line never
 * kills a working stream.
 *
 * Verified live (herdr 0.9.5): a `pane.agent_status_changed` subscription without
 * `pane_id` is refused with `invalid_request — missing field `pane_id``; generic
 * kinds (`tab.closed`, …) are accepted alone and the pushed line is
 * `{"data":{"tab_id":"w5J:t9","type":"tab_closed","workspace_id":"w5J"},"event":"tab_closed"}`.
 */
import { createConnection, type Socket } from "node:net";

import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError } from "../errors.ts";
import { isRecord, PEEK_CHARS, peek, type EventEnvelope, type Subscription } from "../herdr-types.ts";

/** Handshake timeout: a herdr that does not answer `subscription_started` in time is not there. */
export const SUBSCRIBE_TIMEOUT_MS = 15_000;

const METHOD = "events.subscribe";

/** Errno codes that mean "there is no herdr at the other end" (same set as socket.ts). */
const UNREACHABLE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

export interface EventStreamHandlers {
	/** Every pushed line, parsed. Only a signal for the caller (refresh the snapshot). */
	onEvent(event: EventEnvelope): void;
	/** The connection ended after the handshake (never after our own `close()`). */
	onClosed(reason: string): void;
	/** A line the protocol does not promise, skipped: reported, never guessed at. */
	onNotice?(reason: string): void;
}

export interface EventConnection {
	/** Resolves on `subscription_started`; rejects with a §10 error otherwise. */
	readonly started: Promise<void>;
	close(): void;
}

export interface EventOpenOptions {
	subscriptions: Subscription[];
	handlers: EventStreamHandlers;
}

export interface EventTransport {
	open(opts: EventOpenOptions): EventConnection;
}

export interface SocketEventTransportOptions {
	socketPath: string | undefined;
	timeoutMs?: number;
}

let seq = 0;

export function socketEventTransport(opts: SocketEventTransportOptions): EventTransport {
	const socketPath = opts.socketPath;
	const timeoutMs = opts.timeoutMs ?? SUBSCRIBE_TIMEOUT_MS;
	return {
		open({ subscriptions, handlers }) {
			if (!socketPath) {
				return { started: Promise.reject(new HerdrUnavailableError("HERDR_SOCKET_PATH ausente")), close: () => {} };
			}
			return openStream({ socketPath, subscriptions, handlers, timeoutMs });
		},
	};
}

interface StreamOptions {
	socketPath: string;
	subscriptions: Subscription[];
	handlers: EventStreamHandlers;
	timeoutMs: number;
}

function openStream(opts: StreamOptions): EventConnection {
	const id = `pi-herdr:events:${process.pid}:${++seq}`;
	/** Set once the handshake settled either way; `started` can no longer change. */
	let handshakeDone = false;
	/** Set only on `subscription_started`: from then on, the end of the stream is worth reporting. */
	let streaming = false;
	let closedByUs = false;
	let reported = false;
	let buffer = "";
	let resolveStarted: () => void = () => {};
	let rejectStarted: (err: Error) => void = () => {};
	const started = new Promise<void>((resolve, reject) => {
		resolveStarted = resolve;
		rejectStarted = reject;
	});
	const sock: Socket = createConnection(opts.socketPath);
	sock.setEncoding("utf8"); // whole characters across chunk borders
	const timer = setTimeout(() => {
		finishHandshake(HerdrToolsError.validation(METHOD_LABEL, `timeout tras ${opts.timeoutMs} ms sin subscription_started (${opts.socketPath})`));
	}, opts.timeoutMs);

	/** Settles `started` once: the first answer wins, every later line is an event. */
	function finishHandshake(err?: Error): void {
		if (handshakeDone) return;
		handshakeDone = true;
		clearTimeout(timer);
		if (err) {
			rejectStarted(err);
			sock.destroy();
			return;
		}
		streaming = true;
		resolveStarted();
	}

	/** Reports the end of the stream once; a stream we closed ourselves is not reported. */
	function reportClosed(reason: string): void {
		if (reported || closedByUs || !streaming) return;
		reported = true;
		opts.handlers.onClosed(reason);
	}

	function consume(line: string): void {
		if (line.trim() === "") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return notPromised(`línea no es JSON: ${line.slice(0, PEEK_CHARS)}`);
		}
		if (isRecord(parsed) && parsed.id === id) {
			// Documented shape of `events_lost` (socket-api.mdx): an error reply with OUR id on the
			// open stream, then herdr closes the connection. Reported as a close so the caller resubscribes.
			if (handshakeDone && isRecord(parsed.error)) return drop(`events_lost: ${peek(parsed.error)}`);
			if (handshakeDone) return;
			if (isRecord(parsed.error)) {
				const code = typeof parsed.error.code === "string" ? parsed.error.code : "unknown";
				const message = typeof parsed.error.message === "string" ? parsed.error.message : JSON.stringify(parsed.error);
				finishHandshake(new HerdrMethodError(METHOD, code, message));
				return;
			}
			const result: unknown = parsed.result;
			if (isRecord(result) && result.type === "subscription_started") finishHandshake();
			else finishHandshake(HerdrToolsError.validation(METHOD_LABEL, `respuesta malformada (esperado subscription_started): ${peek(parsed)}`));
			return;
		}
		const event = parseEvent(parsed);
		if (!event) return notPromised(`línea no reconocida: ${peek(parsed)}`);
		if (streaming) opts.handlers.onEvent(event);
	}

	/** A line the protocol does not promise: fails the handshake if it comes first, else a notice. */
	function notPromised(reason: string): void {
		if (!handshakeDone) drop(reason);
		else opts.handlers.onNotice?.(reason);
	}

	/** `events_lost` or a malformed handshake reply: the stream ends (the caller resubscribes). */
	function drop(reason: string): void {
		if (!handshakeDone) finishHandshake(HerdrToolsError.validation(METHOD_LABEL, reason));
		else {
			reportClosed(reason);
			sock.destroy();
		}
	}

	sock.on("connect", () => {
		sock.write(`${JSON.stringify({ id, method: METHOD, params: { subscriptions: opts.subscriptions } })}\n`);
	});
	sock.on("data", (chunk: string) => {
		buffer += chunk;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			consume(line);
		}
	});
	sock.on("end", () => {
		const why = "herdr cerró la conexión de suscripción";
		if (!handshakeDone) finishHandshake(new HerdrUnavailableError(`socket ${opts.socketPath} inaccesible — ${why}`));
		reportClosed(why);
	});
	sock.on("close", () => reportClosed("conexión de suscripción cerrada"));
	sock.on("error", (err: NodeJS.ErrnoException) => {
		const why = `${err.code ?? "error"} ${err.message}`;
		if (!handshakeDone) finishHandshake(transportError(err, opts.socketPath));
		reportClosed(why);
	});

	return {
		started,
		close() {
			closedByUs = true;
			if (!handshakeDone) finishHandshake(new HerdrUnavailableError("suscripción cerrada antes de arrancar"));
			sock.destroy();
		},
	};
}

const METHOD_LABEL = `herdr ${METHOD}`;

/** `{event: string, data}` or undefined when the line is not an event envelope. */
export function parseEvent(parsed: unknown): EventEnvelope | undefined {
	if (!isRecord(parsed) || typeof parsed.event !== "string" || parsed.event.length === 0) return undefined;
	return { event: parsed.event, data: parsed.data };
}

function transportError(err: NodeJS.ErrnoException, socketPath: string): Error {
	if (err.code && UNREACHABLE_CODES.has(err.code)) {
		return new HerdrUnavailableError(`socket ${socketPath} inaccesible — ${err.code}`);
	}
	return HerdrToolsError.validation(METHOD_LABEL, `socket ${socketPath}: ${err.message}`);
}
