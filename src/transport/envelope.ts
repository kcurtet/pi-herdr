/**
 * One reply line, parsed the same way whichever wire carried it (D13: two transports, one
 * parser): the socket's `{id, result}` / `{id, error}` and `herdr --machine`'s
 * `{id, result}` on stdout / `{id, error}` on stderr.
 */
import { HerdrMethodError, HerdrToolsError } from "../errors.ts";
import { isRecord } from "../herdr-types.ts";

export interface ReplyOptions {
	/** The method the reply answers, for the error messages (`herdr <method>`). */
	method: string;
	/** Where the reply came from (a socket path, a machine): named in a malformed-reply error. */
	source: string;
	/** The id our request carried: a reply with another id is not ours (the socket, one connection per request). */
	requestId?: string;
}

/** The `result` of a `{id, result}` reply; rejects with HerdrMethodError on `{id, error}` and with a validation error on anything else. */
export function parseReply(line: string, opts: ReplyOptions): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return malformed(opts, "the reply is not JSON", line);
	}
	if (!isRecord(parsed)) return malformed(opts, "the reply is not a JSON object", line);
	// One connection per request, but never trust a reply that is not ours.
	if (opts.requestId !== undefined && parsed.id !== opts.requestId) {
		throw HerdrToolsError.validation(`herdr ${opts.method}`, `reply with id ${JSON.stringify(parsed.id)} ≠ ${JSON.stringify(opts.requestId)}`);
	}
	if (isRecord(parsed.error)) {
		const code = typeof parsed.error.code === "string" ? parsed.error.code : "unknown";
		const message = typeof parsed.error.message === "string" ? parsed.error.message : JSON.stringify(parsed.error);
		throw new HerdrMethodError(opts.method, code, message);
	}
	if (!("result" in parsed)) return malformed(opts, `reply with neither result nor error (${opts.source})`, line);
	return parsed.result;
}

function malformed(opts: ReplyOptions, why: string, line: string): never {
	throw HerdrToolsError.validation(`herdr ${opts.method}`, `${why}: ${line.slice(0, 120)}`);
}
