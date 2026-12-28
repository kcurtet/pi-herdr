/**
 * The lines a job prints for an agent or a pane after its protocol line (spec D4 step 3, D6): chrome
 * dropped, the LATEST `lines` kept, `NOTICE_LINE_CHARS` characters each — under pi-monitor's notice budget.
 * Shared by the settle job (#60) and the watch job (#62): the window is `rawWindowFor`, the drops are
 * exactly what `src/readclean.ts` drops unconditionally, spelled for the shell. Pure: a string.
 */

import { rawWindowFor, SIGNALS } from "../readclean.ts";
import { BLOCKED_MARKER, NOTICE_LINE_CHARS } from "./protocol.ts";

/** A JS regex source as an ERE for awk: `(?:`, `\\d`, `\\s` and `\\/` spelled POSIX; backslashes doubled for awk's string literal. `\\b` is `(^|[^A-Za-z0-9_]|$)`: one form for both ends of a line — a trailing one must also match at the end (a wrapped statusline fragment ending in `• high` is a statusline in readclean, and so here). */
function ere(re: RegExp): string {
	return re.source.replaceAll("(?:", "(").replace(/\[\\d([^\]]*)\]/g, "[0-9$1]").replaceAll("\\d", "[0-9]").replaceAll("\\s", "[[:space:]]").replaceAll("\\b", "(^|[^A-Za-z0-9_]|$)").replaceAll("\\/", "/").replaceAll("\\", "\\\\");
}
/** readclean's status mark, in awk: a line with fewer than 2 of the signals is printed (it is not a statusline). */
const STATUS_MARK_AWK = `{ s = 0; ${SIGNALS.map((re) => `if ($0 ~ "${ere(re)}") s++`).join("; ")}; if (s < 2) print }`;

const SPINNER_CHARS = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const RULE_RUN = "[─━═]{4,}";

/**
 * The read of an agent or a pane as one pipeline: `herdr … read --lines <window>` on the left, the latest
 * `lines` clean lines out. The chrome is exactly what `src/readclean.ts` drops unconditionally: a rule,
 * a TUI label, a spinner (a rule run on either side of the spinner char), a statusline (≥2 of its
 * signals in one line — a diffstat `↑2 ↓1` has one and is a reply), the input prompt (ending in `$` —
 * a path-only answer is a reply) and the blank padding (spaces and the `│` border). The raw window is
 * `rawWindowFor`: the snapshot's tail is chrome and the reply sits above it (seen live: a 10-line
 * window held only chrome).
 */
export function agentLinesFilter(lines: number): string {
	return [
		`grep -v '${BLOCKED_MARKER}'`,
		`grep -vE '^[[:space:]]*[─━═]+[[:space:]]*│?[[:space:]]*$'`,
		`grep -vE '^[[:space:]]*(Thinking blocks: (hidden|shown)|Thinking(\\.\\.\\.|…))[[:space:]]*$'`,
		`grep -vE '${SPINNER_CHARS}.*${RULE_RUN}|${RULE_RUN}.*${SPINNER_CHARS}'`,
		// The awk needs GNU Awk: interval expressions (`{4,}` in the signals) and multibyte brackets.
		`awk '${STATUS_MARK_AWK}'`,
		`grep -vE '^[[:space:]]*[~/][^ ]*( \\([^)]*\\))?\\$[[:space:]]*$'`,
		`grep -vE '^[[:space:]]*│?[[:space:]]*$'`,
		`tail -n ${lines}`,
		// `cut -c` counts characters only under a UTF-8 locale (bytes under C): a multibyte reply is never cut mid-character.
		`LC_ALL=C.UTF-8 cut -c1-${NOTICE_LINE_CHARS}`,
	].join(" | ");
}

/** `<herdr> <agent|pane> read <target> --source recent-unwrapped --lines <window> | <filter>`: the read step of a job. */
export function readLinesStep(herdr: string, { kind, target }: { kind: "agent" | "pane"; target: string }, lines: number): string {
	return `${herdr} ${kind} read ${target} --source recent-unwrapped --lines ${rawWindowFor(lines)} 2>/dev/null | ${agentLinesFilter(lines)}`;
}
