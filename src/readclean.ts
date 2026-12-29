/**
 * Cleaning the TUI chrome of pi from pane reads (`agent.read` / `pane.read` with source `recent_unwrapped`).
 *
 * `recent-unwrapped` returns the raw terminal snapshot: full-width rules that
 * leave remnants when wrapped (`──`), statusline blocks (cwd `(branch)`,
 * stats `↑↓`, `N%/ctx (auto)`, ratio `(38.0%)`, cost, model) and bursts of
 * padding blanks. After a resize several blocks may sit stacked in the
 * scrollback with real content in between, so the filtering is per
 * line with local context — not "crop from the marker to the end".
 *
 * Anti false positives (review 140b31a): a real statusline line always
 * accumulates several signals (↑↓ + %/ctx + $ + mode), while prose that
 * looks like a statusline (`142/150 (94.7%)`, `$12.34 without VAT`, `↑2 ↓1`) has only
 * one. That is why a MARK requires ≥2 signals on the same line, and weak
 * lines only count as chrome with a marker (not a rule: rules may be
 * content) at ≤3 lines. The only unconditional witnesses are by
 * pattern (`UI_LABEL`: exact labels of the TUI), never by position: the agent's
 * final message lives right at the end of the snapshot.
 *
 * Also windowing: `rawWindowFor` (how many raw lines to ask for so that N clean
 * ones remain) and `lastCleanLines` (the last N clean lines, dedented) — what
 * herdr_read, herdr_status, herdr_ask, herdr_run and a settle's output consume.
 *
 * Deliberately NOT touched: the right border `│` of content lines
 * nor box tables (`├──┤`): telling a real table border apart is fragile.
 * Nor are multiple blanks inside quoted code blocks preserved
 * nor markdown hard breaks (two trailing spaces): in a terminal
 * snapshot that whitespace is padding in 99% of the cases.
 */

/** Default de `lines` de herdr_read / herdr_status y de la salida de un settle. */
export const READ_DEFAULT_LINES = 200;

/** A rule line: repeated box separators, with an optional right border. */
const RULE = /^(?:[─━═]+)\s*│?$/;

/** pi's statusline signals; a line is a MARK with ≥2 on the same line. */
export const SIGNALS: RegExp[] = [
	/\d+(?:\.\d+)?%\s*\/\s*[\d.]+[KM]?\s*\(auto\)/, // 4.8%/1.0M (auto)
	/[\d.]+[kKM]?\s*\/\s*[\d.]+[KM]?\s*\(\d+(?:\.\d+)?%\)/, // 380k/1.0M (38.0%)
	/↑\d+[kKM]\s+↓\d+[kKM]/, // ↑44k ↓19k (with a unit; a diffstat ↑2 ↓1 does not reach 2 signals)
	/\$\d+(?:\.\d+)?\b/, // $0.318 / $22.37
	/━{2,}─{2,}/, // barra de progreso ━━━─────
	/[•·]\s*(?:high|medium|low|auto|thinking)\b/, // glm-5.3 • high
	/\d+h:\d+%\s+left\b/, // 5h:61% left (custom statusline: session budget)
	/\(↺in\s+[^)]+\)/, // (↺in 2h 58m) (custom statusline: reset countdown)
	/\bmonth:\d+\/\d+/, // month:1000/1000 (custom statusline: usage window)
];

/** Exact labels of pi's TUI, always chrome (live fixtures 0.9.5):
 * "Thinking blocks: hidden|shown" and the placeholder "Thinking..." of a
 * collapsed reasoning block (seen in the settle output of a dispatched pi). */
const UI_LABEL = /^(?:Thinking blocks: (?:hidden|shown)|Thinking(?:\.\.\.|…))$/;

/** Radius (lines) in which to look for a marker that vouches for the chrome. */
const CHROME_RADIUS = 3;

/** pi's activity spinner: a braille spinner character + a run of rule. */
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

function isSpinner(line: string): boolean {
	return SPINNER.test(line) && /[─━═]{4,}/.test(line);
}

function isBlankLine(line: string): boolean {
	const t = line.trim();
	// padding-only lines inside pi's box: spaces + right border
	return t === "" || t === "│";
}

function isRule(line: string): boolean {
	return RULE.test(line.trim()) || UI_LABEL.test(line.trim());
}

/** A statusline line: ≥2 accumulated signals (see the header). */
function isStatusMark(line: string): boolean {
	return SIGNALS.filter((p) => p.test(line)).length >= 2;
}

/** Weak lines: they only count as chrome next to a nearby marker.
 * Input prompt, cwd (branch), new-messages hint and wrapped fragments
 * of the statusline itself (provider/model without the full signals). */
function isStatusSide(line: string): boolean {
	const t = line.trim();
	return (
		/^~\s*•\s*\S+/.test(t) ||
		/^~(?:\/\S*)?$/.test(t) || // cwd of the statusline without a branch (~/.pi/agent)
		/^~?\S*\s+\([^\s()]+\)\s*$/.test(t) ||
		/^↓\s*Jump to latest message/.test(t) ||
		/^\([a-z0-9][a-z0-9.-]*\)\s*\S+/.test(t) ||
		/[•·]$/.test(t)
	);
}

/** Is there a marker (not a rule) at ≤CHROME_RADIUS lines, the line itself excluded? */
function markNearby(lines: string[], i: number): boolean {
	for (let j = Math.max(0, i - CHROME_RADIUS); j <= Math.min(lines.length - 1, i + CHROME_RADIUS); j++) {
		if (j !== i && isStatusMark(lines[j])) return true;
	}
	return false;
}

/** A clean snapshot: no rules, no statusline (a mark ≥2 signals or a weak line
 * with a mark nearby), no input prompts, blanks collapsed to at most
 * one. */
export function cleanAgentRead(raw: string): string {
	const lines = raw.replace(/\r\n/g, "\n").split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (isRule(line) || isSpinner(line)) continue;
		if (isBlankLine(line)) {
			if (kept.length === 0 || isBlankLine(kept[kept.length - 1])) continue;
			kept.push("");
			continue;
		}
		if (isStatusMark(line)) continue;
		if (isStatusSide(line) && markNearby(lines, i)) continue;
		if (line.trim() === ">" && markNearby(lines, i)) continue;
		// resto envuelto del statusline: palabra corta justo debajo de una marca
		if (/^\S{1,8}$/.test(line.trim()) && [i - 1, i - 2, i - 3].some((j) => isStatusMark(lines[j] ?? ""))) {
			continue;
		}
		kept.push(line.replace(/[ \t]+$/, ""));
	}
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept.join("\n");
}

/** Hard cap on raw lines requested per read (the model never needs more). */
export const MAX_RAW_LINES = 2000;

/** Raw lines asked per clean line (TUI chrome is dropped by cleaning) plus a fixed margin of statusline/blank lines. */
const RAW_WINDOW_FACTOR = 3;
const RAW_WINDOW_MARGIN = 20;

/** Raw window to ask herdr for so that cleaning still leaves `lines` clean lines. */
export function rawWindowFor(lines: number): number {
	return Math.min(MAX_RAW_LINES, lines * RAW_WINDOW_FACTOR + RAW_WINDOW_MARGIN);
}

/** Last `lines` clean lines of a raw read: leading blanks of the window dropped and
 * the common leading-space prefix (pi's box margin) removed. */
export function lastCleanLines(raw: string, lines: number): string[] {
	if (lines <= 0) return [];
	const cleaned = cleanAgentRead(raw);
	if (cleaned === "") return [];
	const kept = cleaned.split("\n").slice(-lines);
	while (kept.length > 0 && kept[0].trim() === "") kept.shift();
	return dedent(kept);
}

/** Strips the longest run of leading spaces shared by every non-blank line. */
function dedent(lines: string[]): string[] {
	const indents = lines.filter((l) => l.trim() !== "").map((l) => l.match(/^ */)![0].length);
	const common = indents.length > 0 ? Math.min(...indents) : 0;
	return common === 0 ? lines : lines.map((l) => l.slice(common));
}
