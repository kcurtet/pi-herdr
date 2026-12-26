/**
 * Transport over herdr's unix socket. The ONLY place that knows the wire:
 * one connection per request, one JSON line each way.
 *
 *   → {id, method, params}\n
 *   ← {id, result}\n            → resolves with `result`
 *   ← {id, error:{code,message}}\n  → rejects with HerdrMethodError (format §10)
 *
 * Everything above this file sees `Transport` and `unknown` results.
 */
import { createConnection, type Socket } from "node:net";

import { HerdrMethodError, HerdrToolsError, HerdrUnavailableError } from "../errors.ts";
import { isRecord, type RequestEnvelope } from "../herdr-types.ts";

/** Timeout per control command (spec §3). */
export const CONTROL_TIMEOUT_MS = 15_000;

export interface Transport {
	request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface SocketTransportOptions {
	/** Without a path every request fails as "sin herdr" — no sentinel ever reaches the socket. */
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
			request: () => Promise.reject(new HerdrUnavailableError("HERDR_SOCKET_PATH ausente")),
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
			finish(() => reject(HerdrToolsError.validation(`herdr ${method}`, `timeout tras ${timeoutMs} ms sin respuesta (${socketPath})`)));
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
					: reject(new HerdrUnavailableError(`socket ${socketPath} inaccesible — conexión cerrada sin respuesta`)),
			);
		});
		sock.on("error", (err: NodeJS.ErrnoException) => {
			finish(() => reject(transportError(err, socketPath, method)));
		});
	});
}

/** Socket-level failures: a herdr we cannot reach is "sin herdr"; anything else is a §10 error. */
function transportError(err: NodeJS.ErrnoException, socketPath: string, method: string): Error {
	if (err.code && UNREACHABLE_CODES.has(err.code)) {
		return new HerdrUnavailableError(`socket ${socketPath} inaccesible — ${err.code}`);
	}
	return HerdrToolsError.validation(`herdr ${method}`, `socket ${socketPath}: ${err.message}`);
}

function unwrap(method: string, line: string, socketPath: string, requestId: string): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return throwMalformed(method, "respuesta no es JSON", line);
	}
	if (!isRecord(parsed)) return throwMalformed(method, "respuesta no es un objeto JSON", line);
	// One connection per request, but never trust a reply that is not ours.
	if (parsed.id !== requestId) {
		throw HerdrToolsError.validation(`herdr ${method}`, `respuesta con id ${JSON.stringify(parsed.id)} ≠ ${JSON.stringify(requestId)}`);
	}
	if (isRecord(parsed.error)) {
		const code = typeof parsed.error.code === "string" ? parsed.error.code : "unknown";
		const message = typeof parsed.error.message === "string" ? parsed.error.message : JSON.stringify(parsed.error);
		throw new HerdrMethodError(method, code, message);
	}
	if (!("result" in parsed)) {
		return throwMalformed(method, `respuesta sin result ni error (${socketPath})`, line);
	}
	return parsed.result;
}

function throwMalformed(method: string, why: string, line: string): never {
	throw HerdrToolsError.validation(`herdr ${method}`, `${why}: ${line.slice(0, 120)}`);
}
