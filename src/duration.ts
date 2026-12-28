/**
 * A duration string (#88): the one parser behind `timeout`, the watcher's clock of `herdr_launch`
 * and `herdr_agent` (#92). Pure — no I/O, no locale.
 *
 *   "90"                       a plain integer is seconds
 *   "90s" | "45m" | "2h"       one unit: seconds, minutes, hours (case-insensitive)
 *   "1h30m" | "1h30m10s"       mixed, in the order h → m → s, every part with its unit, none repeated
 *
 * Spaces around are trimmed. Anything else is refused (`undefined`): an empty string, a unit alone (`"m"`),
 * an unknown unit (`"45x"`), decimals, an out-of-order or repeated unit, a bare number after a unit (`"1h30"`),
 * zero (however written), negatives, a value too large to be a safe count of milliseconds — and anything that is
 * not a string: a bare number (`45` — the parameter is declared a string, so the schema refuses it before it reaches here),
 * NaN, null. The caller is the authority for a model that bypasses the schema.
 */

import { HerdrToolsError } from "./errors.ts";
import { peek } from "./herdr-types.ts";

/** The three forms the teaching error shows. */
export const DURATION_FORMS = "30s, 45m o 2h";

/** The validation error for a value that is not a duration: the forms, and what was received. */
export function durationError(what: string, value: unknown): HerdrToolsError {
	return HerdrToolsError.validation(what, `debe ser una duración: ${DURATION_FORMS} (un número entero son segundos); recibido ${peek(value)}`);
}

const PLAIN = /^(\d+)$/;
const MIXED = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;

/** The duration in milliseconds, or `undefined` when the value is refused. */
export function parseDuration(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	if (text === "") return undefined;
	const plain = PLAIN.exec(text);
	if (!plain && !MIXED.test(text)) return undefined;
	const [h, m, s] = plain ? [0, 0, Number(plain[1])] : (MIXED.exec(text) ?? []).slice(1, 4).map((n) => (n === undefined ? 0 : Number(n)));
	const ms = ((h * 60 + m) * 60 + s) * 1000;
	return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}
