/**
 * Agent names for a launch (spec §4.2): explicit (validated) or a slug of the
 * task with anti-collision suffixes. herdr's rule: `^[a-z][a-z0-9_-]{0,31}$`,
 * unique among live agents.
 */
import { AGENT_NAME_MAX_LEN, AGENT_NAME_RE } from "../herdr-types.ts";
import { HerdrToolsError } from "../errors.ts";

/** Function words that add no identity to a slug (ES + EN). */
const STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"that",
	"this",
	"del",
	"las",
	"los",
	"que",
	"por",
	"una",
	"con",
	"sin",
	"para",
]);

/** Suffix range tried for the default slug before giving up. */
const MAX_SUFFIX = 99;
const SLUG_WORDS = 3;
const MIN_WORD_LEN = 3;

/**
 * Slug of the task: first 3 words of ≥3 chars, `[a-z0-9-]`, max 32; "" when
 * nothing qualifies. NAME_RE demands an alphabetic start: a slug that starts
 * with a digit gets the `t-` prefix (trimmed so the prefix stays under 32).
 */
export function slugify(task: string): string {
	const normalized = task
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase();
	const words = normalized
		.split(/[^a-z0-9]+/)
		.filter((w) => w.length >= MIN_WORD_LEN && !STOPWORDS.has(w))
		.slice(0, SLUG_WORDS);
	if (words.length === 0) return "";
	const slug = words.join("-").slice(0, AGENT_NAME_MAX_LEN).replace(/-+$/, "");
	if (/^[0-9]/.test(slug)) return `t-${slug}`.slice(0, AGENT_NAME_MAX_LEN).replace(/-+$/, "");
	return slug;
}

/** Candidate with a suffix, kept under the 32-char limit. */
export function withSuffix(base: string, suffix: string): string {
	const room = AGENT_NAME_MAX_LEN - suffix.length;
	return base.slice(0, room) + suffix;
}

export interface NameInput {
	task: string;
	/** Explicit name, when the caller passed one. */
	explicit?: string;
	/** Live agent names (herdr) + the names of this session's live launches. */
	taken: Set<string>;
	/** Fallback when the task yields no slug: `task-<id>`. */
	taskId: string;
}

/** herdr's rule, checked before anything is created. Returns the name for chaining. */
export function assertValidName(name: string, what = `herdr_launch name "${name}"`): string {
	if (!AGENT_NAME_RE.test(name)) {
		throw HerdrToolsError.validation(
			what,
			`invalid (it must satisfy ^[a-z][a-z0-9_-]{0,31}$: lowercase letters, digits, - and _, starting with a letter, at most ${AGENT_NAME_MAX_LEN} chars)`,
		);
	}
	return name;
}

/**
 * Resolves the agent name. Explicit: validated, and a collision is an error with
 * the `-2` suggestion. Default: the slug, then `-2`..`-99`; no slug at all →
 * `task-<taskId>`.
 */
export function resolveAgentName(input: NameInput): string {
	if (input.explicit !== undefined) {
		const name = assertValidName(input.explicit);
		if (input.taken.has(name)) {
			throw HerdrToolsError.validation(`herdr_launch name "${name}"`, `a live agent with that name already exists; try "${withSuffix(name, "-2")}"`);
		}
		return name;
	}
	const base = slugify(input.task) || `task-${input.taskId}`;
	return freeName(base, input.taken, `herdr_launch name "${base}"`);
}

/**
 * The first free name among `base` and `-2`..`-99`; the error names `what` and asks for an explicit name.
 * Shared by the launch's two namings (#56): the agent's name and the worktree's (branch, directory) suffix the same way against the live names.
 */
export function freeName(base: string, taken: Set<string>, what: string): string {
	for (const candidate of [base, ...suffixCandidates(base)]) {
		if (!taken.has(candidate)) return candidate;
	}
	throw HerdrToolsError.validation(what, `no free name left after ${MAX_SUFFIX - 1} collisions; pass an explicit \`name\``);
}

export function suffixCandidates(base: string): string[] {
	const out: string[] = [];
	for (let i = 2; i <= MAX_SUFFIX; i++) out.push(withSuffix(base, `-${i}`));
	return out;
}
