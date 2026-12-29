/**
 * Role profiles (NUT-196, NUT-199): one file per role under the agent directory the session runs from —
 * `profiles/<role>.md`, YAML front matter + a Markdown body — read on every call, no reload. The body is
 * the role's prompt (the appended system prompt of the child); the front matter carries what the role
 * declares: `thinking` (required), `skills`, `extensions` (lists, or `all` = inherit the user's profile),
 * `tools` (an allowlist; absent = every tool), `model` (absent = the session's default).
 *
 * The profile is the base of a launch: an explicit `skills` / `extensions` / `tools` list may only NARROW it
 * (a name the profile does not carry is refused, naming the profile's), `thinking` must equal the profile's,
 * an explicit `model` overrides, and an explicit `appendSystemPrompt` goes after the body (`composeProfile`).
 *
 * The front-matter parser is this package's own copy, no dependency: the same YAML subset the harness
 * script reads — `key: value`, `key: [a, b]`, `key: a, b`, or `key:` followed by `- item` lines; a comment
 * is a line or a tail that starts with `#`. Anything else is an error naming the file and the line, so a
 * malformed role never launches without its profile.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { HerdrToolsError } from "./errors.ts";
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "./tiers.ts";

export const PROFILE_KEYS = ["name", "description", "thinking", "skills", "extensions", "tools", "model"] as const;
const LIST_KEYS = ["skills", "extensions", "tools"] as const;
const STRING_KEYS = ["name", "description", "thinking", "model"] as const;
/** The value of `skills` / `extensions` that means «inherit the user's profile» (pi's native discovery). */
export const INHERIT_ALL = "all";
/** The harness the role files ship with, and the way to install it on a machine without it: the agent directory is the clone. */
const HARNESS_INSTALL = "git clone git@github.com:kcurtet/agent-home.git";

/** A role file after the parse. The role is named by its file: `profiles/<name>.md`. */
export interface RoleProfile {
	name: string;
	/** What the role is for — what the launch tools show when they list or refuse a role. */
	description: string;
	thinking: ThinkingLevel;
	/** `all`: pi's own discovery. A list: only those (`[]` = none — the key's absence in the file). */
	skills: typeof INHERIT_ALL | string[];
	extensions: typeof INHERIT_ALL | string[];
	/** The allowlist for pi's `--tools`; absent = every tool. */
	tools?: string[];
	/** `provider/modelId`; absent = the session's default model. */
	model?: string;
	/** The Markdown body: the role's prompt ("" = none). */
	body: string;
}

/** The role files: `profiles/` under the agent directory the session runs from (pi's own `getAgentDir()`, the launch's `agentDir`). */
export function profilesDirFor(agentDir: string): string {
	return join(agentDir, "profiles");
}

const unquote = (value: string): string => value.replace(/^["'](.*)["']$/, "$1");

/**
 * A list key's value on one line: a closed flow sequence `[a, b]`, or a comma string of names (`a, b`, or one name).
 * Anything YAML would type otherwise is refused at the line — `true`, `false`, `null`, a number, a `{…}` mapping —
 * and so is a `[` that never closes: a bare word would otherwise become a one-item list without anybody writing one.
 */
function isListValue(value: string): boolean {
	if (value.startsWith("[")) return value.endsWith("]");
	return !/^(?:true|false|null|~)$/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value) && !value.startsWith("{") && !value.includes("[") && !value.includes("]");
}

/** A list value on one line: a flow sequence `[a, b]`, or a comma string `a, b`; quotes come off, blanks go. A comma inside quotes is part of the item. */
function splitList(value: string): string[] {
	const inner = value.startsWith("[") ? value.slice(1, value.endsWith("]") ? -1 : undefined) : value;
	const items: string[] = [];
	let item = "";
	let quote = "";
	for (const ch of inner) {
		if (quote !== "") {
			if (ch === quote) quote = "";
			else item += ch;
		} else if ((ch === '"' || ch === "'") && item.trim() === "") quote = ch; // a quote opens only at an item's start: an apostrophe inside a name is a character
		else if (ch === ",") {
			items.push(item.trim());
			item = "";
		} else item += ch;
	}
	items.push(item.trim());
	return items.filter((i) => i !== "");
}

/** The parse of one role file; `file` names it in every error, with the line. */
export function parseRoleFile(text: string, file: string): RoleProfile {
	const name = file.split("/").pop()!.replace(/\.md$/, "");
	const lines = text.replace(/^\uFEFF/, "").split("\n");
	const error = (line: number, why: string): Error => new Error(`${file}:${line} — ${why}`);
	if (lines[0]?.trim() !== "---") throw error(1, "no front matter: the file does not start with a `---` line");
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end < 0) throw new Error(`${file} — the front matter is not closed: the second \`---\` line is missing`);

	/** The front matter as read: a string per scalar key, a list per list key; and the line each key sits on. */
	const raw = new Map<string, string | string[]>();
	const at = new Map<string, number>();
	/** The list a bare `key:` opened: the `- item` lines that follow go to it. */
	let list: string[] | undefined;
	for (let index = 1; index < end; index++) {
		const line = lines[index].replace(/(^|\s)#.*$/, "").trim();
		if (line === "") continue;
		const lineNo = index + 1;
		if (/^-\s*/.test(line)) {
			if (!list) throw error(lineNo, "a list item outside a list");
			list.push(unquote(line.replace(/^-\s*/, "")));
			continue;
		}
		const pair = /^([a-z]+):(?:\s*(.*))?$/.exec(line);
		if (!pair) throw error(lineNo, `not understood: "${line}"`);
		const [, key, value = ""] = pair;
		if (!(PROFILE_KEYS as readonly string[]).includes(key)) throw error(lineNo, `unknown key "${key}" (valid: ${PROFILE_KEYS.join(", ")})`);
		if (raw.has(key)) throw error(lineNo, `${key} given twice: a role is named once`);
		at.set(key, lineNo);
		list = undefined;
		if (value === "" && (LIST_KEYS as readonly string[]).includes(key)) {
			list = [];
			raw.set(key, list);
		} else if ((LIST_KEYS as readonly string[]).includes(key)) {
			if (!isListValue(value)) throw error(lineNo, `${key} "${value}": a list was expected (${key}: a, b or ${key}: [a, b])`);
			raw.set(key, splitList(value));
		} else {
			raw.set(key, unquote(value).trim());
		}
	}

	const errorAt = (key: string, why: string): Error => error(at.get(key) ?? 1, why);
	const scalar = (key: (typeof STRING_KEYS)[number]): string | undefined => {
		const value = raw.get(key);
		if (value === undefined) return undefined;
		if (typeof value !== "string" || value === "") throw errorAt(key, `${key}: a value is expected`);
		return value;
	};
	/** A list key's value: always an array — the parse refused anything else at its line. */
	const listOf = (key: (typeof LIST_KEYS)[number]): string[] | undefined => raw.get(key) as string[] | undefined;
	/** `skills` / `extensions`: `all` alone, or the list (absent = none). */
	const inheritable = (key: "skills" | "extensions"): typeof INHERIT_ALL | string[] => {
		const value = listOf(key) ?? [];
		if (value.length === 1 && value[0] === INHERIT_ALL) return INHERIT_ALL;
		if (value.includes(INHERIT_ALL)) throw errorAt(key, `${key} "${value.join(", ")}": \`all\` stands alone`);
		return value;
	};
	const tools = listOf("tools");
	if (tools?.includes(INHERIT_ALL)) throw errorAt("tools", `tools "${tools.join(", ")}": omit the key for every tool`);

	const thinking = scalar("thinking");
	if (thinking === undefined) throw new Error(`${file} — thinking is missing (required: ${THINKING_LEVELS.join(", ")})`);
	if (!isThinkingLevel(thinking)) throw errorAt("thinking", `thinking "${thinking}" is not a level (valid: ${THINKING_LEVELS.join(", ")})`);
	const declared = scalar("name");
	if (declared !== undefined && declared !== name) throw errorAt("name", `name "${declared}": a role is named by its file, here "${name}"`);
	const model = scalar("model");
	// The body is the role's prompt: a role without one is not a role — refused like a missing key, where it was expected.
	const body = lines.slice(end + 1).join("\n").trim();
	if (body === "") throw error(end + 2, "the body is empty: the role's prompt is expected below the second ---");
	return {
		name,
		description: scalar("description") ?? "",
		thinking,
		skills: inheritable("skills"),
		extensions: inheritable("extensions"),
		...(tools !== undefined ? { tools } : {}),
		...(model !== undefined ? { model } : {}),
		body,
	};
}

/** The directory a profile was asked of is not there: `readProfile` says the layout and the install command. */
export class ProfilesDirMissing extends Error {
	constructor(readonly dir: string) {
		super(`${dir} does not exist`);
	}
}

/** Every role file of a directory, by role name (the file's), in file order; anything but `*.md` is not a role. */
export function loadProfiles(dir: string): Map<string, RoleProfile> {
	let files: string[];
	try {
		files = readdirSync(dir).filter((file) => file.endsWith(".md")).sort();
	} catch (err) {
		const why = err instanceof Error && "code" in err ? String(err.code) : String(err);
		if (why === "ENOENT") throw new ProfilesDirMissing(dir);
		throw new Error(`${dir} cannot be read (${why})`);
	}
	const profiles = new Map<string, RoleProfile>();
	for (const file of files) {
		const path = join(dir, file);
		profiles.set(file.slice(0, -".md".length), parseRoleFile(readFileSync(path, "utf8"), path));
	}
	return profiles;
}

/** The role by name; unknown → the refusal listing every known role with its description, one per line. */
export function resolveProfile(name: string, profiles: Map<string, RoleProfile>, what: string): RoleProfile {
	const profile = profiles.get(name);
	if (profile !== undefined) return profile;
	const available = [...profiles].map(([role, { description }]) => `  ${role} — ${description}`);
	throw HerdrToolsError.validation(`${what} profile "${name}"`, `unknown; available:\n${available.join("\n")}`);
}

/** The profile of a launch: read from disk on this call — the directory, then the role; every error is the tool's. */
export function readProfile(name: string, agentDir: string, what: string): RoleProfile {
	try {
		return resolveProfile(name, loadProfiles(profilesDirFor(agentDir)), what);
	} catch (err) {
		if (err instanceof HerdrToolsError) throw err;
		if (err instanceof ProfilesDirMissing) {
			// The usual case is a harness that predates the role files: updating it comes first; a clone into an agent directory that already has pi's own files would fail.
			throw HerdrToolsError.validation(
				`${what} profile`,
				`${err.dir} does not exist — the role files are the harness's, one per role under the agent directory (<role>.md, YAML front matter + the role's prompt); update the harness: git -C ${agentDir} pull (a machine without it: ${HARNESS_INSTALL} ${agentDir}, into an empty directory)`,
			);
		}
		throw HerdrToolsError.validation(`${what} profile`, err instanceof Error ? err.message : String(err));
	}
}

/** What a call may pass on top of a profile — the launch's own fields, untyped until checked here. */
export interface ProfileCall {
	skills?: unknown;
	extensions?: unknown;
	tools?: unknown;
	tier?: unknown;
	thinking?: unknown;
	model?: unknown;
	appendSystemPrompt?: unknown;
}

/** What the composed profile hands the pi flags: every value checked, in the shape `buildPiArgs` takes. */
export interface ComposedProfile {
	skills: typeof INHERIT_ALL | string[];
	extensions: typeof INHERIT_ALL | string[];
	tools?: string[];
	thinking: ThinkingLevel;
	model?: string;
	/** Always there: the body, the call's explicit text after it. */
	appendSystemPrompt: string;
}

const describe = (v: unknown): string => JSON.stringify(v) ?? String(v);

/** A name list, as the tool receives it: a non-empty array of non-empty strings. */
function isNameList(v: unknown): v is string[] {
	return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim().length > 0);
}

/**
 * NUT-196: the profile is the base. The call's list keeps the profile's order and may only drop from it —
 * a name the profile does not carry is refused, naming the profile's. `all`, or a `tools` the profile leaves
 * open (every tool), carries every name: the call's list is the child's, as given.
 */
function narrow(key: (typeof LIST_KEYS)[number], base: typeof INHERIT_ALL | string[] | undefined, call: unknown, profile: RoleProfile, what: string): typeof INHERIT_ALL | string[] | undefined {
	if (call === undefined) return base;
	if (!isNameList(call)) throw HerdrToolsError.validation(`${what} ${key}`, `with a profile, a list of names that narrows the profile's (received ${describe(call)})`);
	if (base === undefined || base === INHERIT_ALL) return call;
	const outside = call.filter((name) => !base.includes(name));
	if (outside.length > 0) throw HerdrToolsError.validation(`${what} ${key}`, `${outside.map((n) => `"${n}"`).join(", ")} is not in the ${profile.name} profile's ${key} (${base.join(", ")}): a list may only narrow the profile's`);
	return base.filter((name) => call.includes(name));
}

/** The role's prompt: the body (never empty — the parse refuses that), the call's explicit text after it, a blank line between. */
function appended(body: string, call: unknown): string {
	const text = typeof call === "string" ? call.trim() : "";
	return text === "" ? body : `${body}\n\n${text}`;
}

/**
 * The combination rule of NUT-196 (decision 3): the profile is the base. `skills` / `extensions` / `tools`:
 * the profile's, narrowed by the call's list (a name outside is refused); `thinking`: the profile's — equal
 * on the call is a no-op, different is refused, and a `tier` does not apply; `model`: the call's overrides;
 * `appendSystemPrompt`: the call's goes after the body.
 */
export function composeProfile(profile: RoleProfile, call: ProfileCall, what: string): ComposedProfile {
	if (profile.body.trim() === "") throw HerdrToolsError.validation(`${what} profile`, `${profile.name}: the role's prompt is empty — the body of its file`);
	if (call.tier !== undefined) throw HerdrToolsError.validation(`${what} tier`, `with a profile the level is the profile's (${profile.name}: ${profile.thinking}); drop the param`);
	if (call.thinking !== undefined && call.thinking !== profile.thinking) {
		throw HerdrToolsError.validation(`${what} thinking`, `"${String(call.thinking)}" is not the ${profile.name} profile's level (${profile.thinking}): the profile fixes it; drop the param or pass "${profile.thinking}"`);
	}
	const skills = narrow("skills", profile.skills, call.skills, profile, what) as typeof INHERIT_ALL | string[];
	const extensions = narrow("extensions", profile.extensions, call.extensions, profile, what) as typeof INHERIT_ALL | string[];
	const tools = narrow("tools", profile.tools, call.tools, profile, what) as string[] | undefined;
	const model = typeof call.model === "string" && call.model.trim() !== "" ? call.model : profile.model;
	return {
		skills,
		extensions,
		...(tools !== undefined ? { tools } : {}),
		thinking: profile.thinking,
		...(model !== undefined ? { model } : {}),
		appendSystemPrompt: appended(profile.body, call.appendSystemPrompt),
	};
}

/** One sentence for the launch's result: what the profile fixed — the level, the model, the lists and the allowlist. */
export function profileSummary(profile: RoleProfile, composed: ComposedProfile): string {
	const list = (v: typeof INHERIT_ALL | string[]): string => (v === INHERIT_ALL ? INHERIT_ALL : v.length > 0 ? v.join(", ") : "none");
	const parts = [`thinking ${composed.thinking}`, ...(composed.model !== undefined ? [`model ${composed.model}`] : []), `skills ${list(composed.skills)}`, `extensions ${list(composed.extensions)}`, ...(composed.tools !== undefined ? [`tools ${composed.tools.join(", ")}`] : [])];
	return `Profile ${profile.name} applied (${parts.join("; ")}).`;
}
