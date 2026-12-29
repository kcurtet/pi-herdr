/**
 * Error contract of the extension (spec #32 §10) — one format, thrown as `Error`
 * so pi shows the model the message and nothing else:
 *
 *   herdr-tools: <what> — <why>                           our own validations / local failures
 *   herdr-tools: herdr <method>: <code> — <message>     failures returned by the socket
 *   herdr-tools: no herdr (<why>)                         HERDR_ENV absent · socket unreachable · protocol ≠ 22
 *   herdr-tools: machine <label> (<target>) unreachable — <why>   a saved machine `herdr --machine` could not reach
 */

const PREFIX = "herdr-tools";

/** Base: owns the prefix. Use `HerdrToolsError.validation()` for the `<what> — <why>` form. */
export class HerdrToolsError extends Error {
	constructor(message: string) {
		super(`${PREFIX}: ${message}`);
		this.name = "HerdrToolsError";
	}

	/** `herdr-tools: <what> — <why>` — our own validations and local failures. */
	static validation(what: string, why: string): HerdrToolsError {
		return new HerdrToolsError(`${what} — ${why}`);
	}
}

/** herdr answered with an error envelope: keeps `method` and `code` for callers
 * that need to branch on them (e.g. `agent_blocked` in the messaging tickets). */
export class HerdrMethodError extends HerdrToolsError {
	readonly method: string;
	readonly code: string;
	readonly herdrMessage: string;

	constructor(method: string, code: string, message: string) {
		super(`herdr ${method}: ${code} — ${message}`);
		this.name = "HerdrMethodError";
		this.method = method;
		this.code = code;
		this.herdrMessage = message;
	}
}

/** herdr is not usable from this session: `herdr-tools: no herdr (<reason>)` (spec §4) — it means OUTSIDE herdr, never a saved machine that did not answer (that is `MachineUnreachableError`). */
export class HerdrUnavailableError extends HerdrToolsError {
	readonly reason: string;

	constructor(reason: string, message = `no herdr (${reason})`) {
		super(message);
		this.name = "HerdrUnavailableError";
		this.reason = reason;
	}
}

/**
 * A saved machine `herdr --machine` could not reach (ssh down, no route, a hung command cut at the deadline):
 * `herdr-tools: machine <label> (<target>) unreachable — <reason>`. Still a `HerdrUnavailableError` for the
 * machines line and the callers that treat it as the wire, not the method; the transport retries it once (D13).
 */
export class MachineUnreachableError extends HerdrUnavailableError {
	constructor(label: string, target: string, reason: string) {
		super(reason, `machine ${label} (${target}) unreachable — ${reason}`);
		this.name = "MachineUnreachableError";
	}
}

/** `err.message` without the `herdr-tools: ` prefix — for nesting inside another §10 message. */
export function withoutPrefix(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.startsWith(`${PREFIX}: `) ? msg.slice(PREFIX.length + 2) : msg;
}

/** The agent is working (herdr refuses its history with `agent_not_idle`) and its visible screen could not be read either. */
export class HerdrScreenUnreadableError extends HerdrToolsError {
	constructor(cause: string) {
		super(`the agent is working and its screen could not be read: ${cause}`);
		this.name = "HerdrScreenUnreadableError";
	}
}
