/**
 * Transport over herdr's unix socket. The ONLY place that knows the wire:
 * one connection per request, one JSON line each way.
 *
 *   → {id, method, params}\n
 *   ← {id, result}\n            → resolves with `result`
 *   ← {id, error:{code,message}}\n  → rejects with HerdrMethodError (format §10)
 *
 * Everything above this file sees `Transport` and `unknown` results; the reply line is
 * parsed by `./envelope.ts`, shared with the `--machine` transport.
 */
import { createConnection, type Socket } from "node:net";

import { HerdrToolsError, HerdrUnavailableError } from "../errors.ts";
import { isRecord, type RequestEnvelope } from "../herdr-types.ts";
import { parseReply } from "./envelope.ts";

/** Timeout per control command (spec §3). */
export const CONTROL_TIMEOUT_MS = 15_000;

export interface Transport {
	request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface SocketTransportOptions {
	/** Without a path every request fails as "no herdr" — no sentinel ever reaches the socket. */
	socketPath: string | undefined;
	timeoutMs?: number;
}

/** Errno codes that mean "there is no herdr at the other end". */
const UNREACHABLE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

let seq = 0;

export function socketTransport(opts: SocketTransportOptions): Transport {
	const socketPath = opts.socketPath;
	if (!socketPath) {
		return {
			request: () => Promise.reject(new HerdrUnavailableError("HERDR_SOCKET_PATH absent")),
		};
	}
	const timeoutMs = opts.timeoutMs ?? CONTROL_TIMEOUT_MS;
	return {
		request(method, params) {
			const id = `pi-herdr:${process.pid}:${++seq}`;
			const envelope: RequestEnvelope<Record<string, unknown>> = { id, method, params };
			return exchange(socketPath, method, `${JSON.stringify(envelope)}\n`, timeoutMs).then((line) => unwrap(method, line, socketPath, id));
		},
	};
}

/** Opens a connection, writes one line, resolves with the first line back. */
function exchange(socketPath: string, method: string, payload: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let buffer = "";
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const sock: Socket = createConnection(socketPath);
		sock.setEncoding("utf8"); // whole characters across chunk borders
		const timer = setTimeout(() => {
			sock.destroy();
			finish(() => reject(HerdrToolsError.validation(`herdr ${method}`, `timeout after ${timeoutMs} ms without a reply (${socketPath})`)));
		}, timeoutMs);
		sock.on("connect", () => sock.write(payload));
		sock.on("data", (chunk: string) => {
			buffer += chunk;
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			const line = buffer.slice(0, nl);
			sock.end();
			finish(() => resolve(line));
		});
		sock.on("end", () => {
			const line = buffer.replace(/\n$/, "");
			finish(() =>
				line.trim().length > 0
					? resolve(line)
					: reject(new HerdrUnavailableError(`socket ${socketPath} unreachable — connection closed without a reply`)),
			);
		});
		sock.on("error", (err: NodeJS.ErrnoException) => {
			finish(() => reject(transportError(err, socketPath, method)));
		});
	});
}

/** Socket-level failures: a herdr we cannot reach is "no herdr"; anything else is a §10 error. */
function transportError(err: NodeJS.ErrnoException, socketPath: string, method: string): Error {
	if (err.code && UNREACHABLE_CODES.has(err.code)) {
		return new HerdrUnavailableError(`socket ${socketPath} unreachable — ${err.code}`);
	}
	return HerdrToolsError.validation(`herdr ${method}`, `socket ${socketPath}: ${err.message}`);
}

function unwrap(method: string, line: string, socketPath: string, requestId: string): unknown {
	return parseReply(line, { method, source: socketPath, requestId });
}
