/**
 * pi CLI flags for a launched child (spec #32 §4.2): skills, extensions,
 * context files, appended system prompt, the tier's model/thinking and the
 * tools allowlist — validated and resolved to paths BEFORE anything is
 * created, then laid out in the order the spec fixes: skills → extensions →
 * context → append → model → thinking → tools.
 *
 * Names are resolved the way pi itself discovers resources (pi 1.12.0):
 * skills under `<agentDir>/skills` and `~/.agents/skills` (a `SKILL.md`
 * directory or a bare `<name>.md`); extensions under `<agentDir>/extensions`,
 * as `owner/repo` packages installed under `<agentDir>/git`, or through the
 * `extensions` / `packages` lists of settings.json. A path is taken as is.
 * Two forms are pi's own and travel untouched: `builtin:<name>` and an npm
 * package source, `npm:<name>[@version]` (NUT-199: a role file's `extensions`
 * may carry one) — `pi -e npm:…` resolves and caches it (packages.md).
 *
 * Whatever the user asks for, with `extensions: false` two extensions are
 * always injected when they exist: herdr's state integration (exact states
 * for the watcher) and THIS extension — the child must be able to talk
 * herdr (§7) —, never twice. With an explicit list the list is the whole
 * truth (D1, NUT-63): nothing is appended behind it — the installed package
 * behind a dev build would register the same tool names twice and pi would
 * refuse to start the child.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { HerdrToolsError } from "./errors.ts";
import { isThinkingLevel, isTier, resolveTierSpec, tierArgs, THINKING_LEVELS, TIERS, type TierMap } from "./tiers.ts";

/** What buildPiArgs needs to know about the orchestrator's pi. The glue (index.ts) fills it from pi's own agent dir. */
export interface PiArgsContext {
	/** pi's config dir (`getAgentDir()`): resources, settings.json, the state integration. */
	agentDir: string;
	/** The orchestrator's `$HOME`: the Agent Skills location `~/.agents/skills/`, and `~/…` paths. */
	home?: string;
	/** The orchestrator's cwd: a relative path in a list is its own, not the agent's. */
	cwd?: string;
	/** This extension's entry file as it was loaded: injected into the child that does not name its extensions, so it gets the herdr tools; with a list, only the list decides whether it carries it. */
	selfExtension: string;
	/** The tool that asks: it labels every error (default `herdr_launch`, the tool these flags are for since #65). */
	tool?: string;
}

export const STATE_EXTENSION_FILE = "herdr-agent-state.ts";

/** herdr's state integration, injected into every child that does not name its extensions (`extensions: false`); never behind an explicit list (D1). */
export function stateExtensionPath(agentDir: string): string {
	return join(agentDir, "extensions", STATE_EXTENSION_FILE);
}

/** The flags before validation (untyped until checked here): the switches, the tier choice and the tiers it resolves against. */
export interface PiFlagsInput {
	skills: unknown;
	extensions: unknown;
	contextFiles: unknown;
	appendSystemPrompt?: unknown;
	tier?: unknown;
	model?: unknown;
	thinking?: unknown;
	/** The tools allowlist (`--tools a,b`): names or patterns such as `herdr_*`; absent = untouched (pi's own selection). */
	tools?: unknown;
	/** The tiers the tier choice resolves against: the builtin constants (`effectiveTiers()`; there is no config file, #65). */
	tiers: TierMap;
}

const invalid = (ctx: PiArgsContext, key: string, why: string): HerdrToolsError => HerdrToolsError.validation(`${ctx.tool ?? "herdr_launch"} ${key}`, why);

function describe(v: unknown): string {
	return JSON.stringify(v) ?? String(v);
}

function isNameList(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
}

function parseListOrBool(ctx: PiArgsContext, key: "skills" | "extensions", v: unknown): boolean | string[] {
	if (v === true || v === false) return v;
	if (isNameList(v)) return v;
	throw invalid(ctx, key, `must be true, false or a list of names (received ${describe(v)})`);
}

function parseBool(ctx: PiArgsContext, key: string, v: unknown): boolean {
	if (typeof v === "boolean") return v;
	throw invalid(ctx, key, `must be true or false (received ${describe(v)})`);
}

function parseText(ctx: PiArgsContext, key: string, v: unknown): string {
	if (typeof v === "string" && v.trim().length > 0) return v;
	throw invalid(ctx, key, "empty — remove it or give a value");
}

function parseTools(ctx: PiArgsContext, v: unknown): string[] | undefined {
	if (v === undefined) return undefined;
	// Not `isNameList`: an empty list is refused too — `--tools ""` would leave the child with no tool at all.
	if (Array.isArray(v) && v.length > 0 && isNameList(v)) return v;
	throw invalid(ctx, "tools", `must be a non-empty list of names (received ${describe(v)})`);
}

/** `tier` / `model` / `thinking` as the tool receives them: anything outside the lists is refused by name. */
function parseTierInput(ctx: PiArgsContext, input: PiFlagsInput): { tier?: (typeof TIERS)[number]; model?: string; thinking?: (typeof THINKING_LEVELS)[number] } {
	if (input.tier !== undefined && !isTier(input.tier)) {
		throw invalid(ctx, "tier", `"${String(input.tier)}" unknown — valid: ${TIERS.join("|")}`);
	}
	if (input.thinking !== undefined && !isThinkingLevel(input.thinking)) {
		throw invalid(ctx, "thinking", `"${String(input.thinking)}" outside the list — valid: ${THINKING_LEVELS.join("|")}`);
	}
	return {
		...(isTier(input.tier) ? { tier: input.tier } : {}),
		...(input.model !== undefined ? { model: parseText(ctx, "model", input.model) } : {}),
		...(isThinkingLevel(input.thinking) ? { thinking: input.thinking } : {}),
	};
}

// ---- paths ----

function isExplicitPath(p: string): boolean {
	return p.startsWith("/") || p.startsWith(".");
}

/** A path item made absolute: `~/…` under `$HOME`, a relative one under the orchestrator's cwd. undefined = it is a name. */
function expandPath(item: string, ctx: PiArgsContext): string | undefined {
	if (item === "~" || item.startsWith("~/")) return resolve(ctx.home ?? "", item.slice(2));
	return isExplicitPath(item) ? resolve(ctx.cwd ?? ".", item) : undefined;
}

function realPath(p: string): string | undefined {
	try {
		return realpathSync.native(p);
	} catch {
		return undefined;
	}
}

/** The same file on disk (through symlinks), or the same literal text when it is not on disk (`builtin:…`). */
function samePath(a: string, b: string): boolean {
	return (realPath(a) ?? a) === (realPath(b) ?? b);
}

function isDirectory(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** An extension directory's entry (pi 1.12.0: `package.json` → `pi.extensions[0]`, else `index.ts` / `index.js`): an existing file, or undefined when there is none. */
function entryFile(path: string): string | undefined {
	if (!isDirectory(path)) return existsSync(path) ? path : undefined;
	const manifest = join(path, "package.json");
	if (existsSync(manifest)) {
		try {
			const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { pi?: { extensions?: unknown } };
			const entry = Array.isArray(pkg.pi?.extensions) ? pkg.pi?.extensions[0] : undefined;
			if (typeof entry === "string" && entry.length > 0) {
				const file = join(path, entry);
				if (existsSync(file)) return file;
			}
		} catch {
			// unreadable manifest: index.* below
		}
	}
	return [join(path, "index.ts"), join(path, "index.js")].find((p) => existsSync(p));
}

interface ParsedSource {
	host: string;
	owner: string;
	repo: string;
}

// Forms accepted: explicit host first; otherwise github.com. git:https://host/o/r[.git] · git:host/o/r[.git] · git:o/r[.git]
const GIT_HOST_SOURCE = /^git:(?:https?:\/\/)?(?<host>[^/]+)\/(?<owner>[^/]+)\/(?<repo>[^/#?]+?)(?:\.git)?$/;
const GIT_SOURCE = /^git:(?<owner>[^/]+)\/(?<repo>[^/#?]+?)(?:\.git)?$/;

function parseGitSource(src: string): ParsedSource | undefined {
	const groups = (GIT_HOST_SOURCE.exec(src) ?? GIT_SOURCE.exec(src))?.groups;
	if (!groups) return undefined;
	return { host: groups.host ?? "github.com", owner: groups.owner ?? "", repo: groups.repo ?? "" };
}

interface Settings {
	extensions?: string[];
	packages?: string[];
}

function readSettings(ctx: PiArgsContext): Settings {
	try {
		return JSON.parse(readFileSync(join(ctx.agentDir, "settings.json"), "utf8")) as Settings;
	} catch {
		return {};
	}
}

function stringList(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The `pi.extensions[0]` entry of a package installed under `<agentDir>/git/<host>/<owner>/<repo>`, if it is there and readable. */
function gitInstalled(source: ParsedSource, ctx: PiArgsContext): string | undefined {
	return entryFile(join(ctx.agentDir, "git", source.host, source.owner, source.repo));
}

function skillDirs(ctx: PiArgsContext): string[] {
	return [join(ctx.agentDir, "skills"), join(ctx.home ?? "", ".agents", "skills")];
}

function resolveSkill(item: string, ctx: PiArgsContext): string {
	const path = expandPath(item, ctx);
	if (path !== undefined) {
		if (existsSync(path)) return path;
		throw invalid(ctx, "skills", `path inexistente: ${item} (${path})`);
	}
	const dirs = skillDirs(ctx);
	for (const dir of dirs) {
		const skill = join(dir, item, "SKILL.md");
		if (existsSync(skill)) return skill;
	}
	for (const dir of dirs) {
		const file = join(dir, `${item}.md`);
		if (existsSync(file)) return file;
	}
	const available = listSkillNames(ctx);
	throw invalid(ctx, "skills", `"${item}" not found (looked up in ${dirs.join(", ")}) — available: ${available.length > 0 ? available.join(", ") : "none"}; or pass a path`);
}

function resolveExtension(item: string, ctx: PiArgsContext): string {
	// pi's own forms, travelled as they came: a built-in extension, or a package source pi installs and caches for this run.
	if (item.startsWith("builtin:") || item.startsWith("npm:")) return item;
	const extensionsDir = join(ctx.agentDir, "extensions");
	const asEntry = (path: string): string => entryFile(path) ?? invalidEntry(ctx, item, path);
	const path = expandPath(item, ctx);
	if (path !== undefined) {
		if (existsSync(path)) return asEntry(path);
		throw invalid(ctx, "extensions", `path inexistente: ${item} (${path})`);
	}
	// 1. <agentDir>/extensions/<name> (file, directory, or with .ts/.js)
	for (const cand of [join(extensionsDir, item), `${join(extensionsDir, item)}.ts`, `${join(extensionsDir, item)}.js`]) {
		if (existsSync(cand)) return asEntry(cand);
	}
	// 2. owner/repo or host/owner/repo: a pi package already installed under <agentDir>/git
	if (item.includes("/")) {
		const source = parseGitSource(`git:${item}`);
		const entry = source ? gitInstalled(source, ctx) : undefined;
		if (entry) return entry;
	}
	const settings = readSettings(ctx);
	// 3. settings.json extensions[] by file name
	for (const entry of stringList(settings.extensions)) {
		const name = basename(entry);
		if (name === item || name.startsWith(`${item}.`)) return entry;
	}
	// 4. settings.json packages[]: npm:<name>[@version] / git:<source>
	for (const src of stringList(settings.packages)) {
		if (src.startsWith("npm:")) {
			const raw = src.slice(4);
			const at = raw.lastIndexOf("@");
			const name = at > 0 ? raw.slice(0, at) : raw;
			if (name === item || basename(name) === item) {
				const dir = join(ctx.agentDir, "npm", "node_modules", name);
				if (existsSync(dir)) return asEntry(dir);
			}
			continue;
		}
		const source = parseGitSource(src);
		if (source?.repo === item) {
			const entry = gitInstalled(source, ctx);
			if (entry) return entry;
		}
	}
	const available = listExtensionNames(ctx);
	throw invalid(ctx, "extensions", `"${item}" not found (looked up in ${extensionsDir}, settings.json and ${join(ctx.agentDir, "git")}) — available: ${available.length > 0 ? available.join(", ") : "none"}; or pass a path`);
}

function invalidEntry(ctx: PiArgsContext, item: string, dir: string): never {
	throw invalid(ctx, "extensions", `"${item}" (${dir}) has no entry: a package.json with pi.extensions or an index.ts was expected`);
}

/** Skill names available to a list / to the completions: pi's dir first, no duplicates. */
export function listSkillNames(ctx: PiArgsContext): string[] {
	const names: string[] = [];
	for (const dir of skillDirs(ctx)) {
		let entries: string[] = [];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const e of entries) {
			const name = e.endsWith(".md") ? e.slice(0, -3) : existsSync(join(dir, e, "SKILL.md")) ? e : undefined;
			if (name && !names.includes(name)) names.push(name);
		}
	}
	return names.sort();
}

/** Installed extensions by the names a list accepts: the extensions dir, settings' extensions[] and packages[]. */
export function listExtensionNames(ctx: PiArgsContext): string[] {
	const names: string[] = [];
	const push = (n: string): void => {
		if (!names.includes(n)) names.push(n);
	};
	try {
		for (const e of readdirSync(join(ctx.agentDir, "extensions"))) {
			if (e === STATE_EXTENSION_FILE) continue;
			push(e.replace(/\.(ts|js)$/, ""));
		}
	} catch {
		// no extensions dir
	}
	const settings = readSettings(ctx);
	for (const entry of stringList(settings.extensions)) push(basename(entry).replace(/\.(ts|js)$/, ""));
	for (const src of stringList(settings.packages)) {
		if (src.startsWith("npm:")) {
			const raw = src.slice(4);
			const at = raw.lastIndexOf("@");
			push(basename(at > 0 ? raw.slice(0, at) : raw));
		} else {
			const source = parseGitSource(src);
			if (source) push(source.repo);
		}
	}
	return names.sort();
}

/**
 * The child's argv. Everything is validated and resolved first (a bad value
 * or an unknown name throws before the caller has created anything); with
 * `extensions: true` nothing is injected: pi's native discovery is the user's.
 * With a list, the list is all the child loads (D1, NUT-63): the herdr
 * integrations come only with `extensions: false`. Says too whether the child
 * carries THIS extension (R1, the mailbox trailer): always without a list;
 * with one, only when it names this very file — a dev build is another one.
 */
export function buildPiArgs(input: PiFlagsInput, ctx: PiArgsContext): { args: string[]; carriesSelf: boolean } {
	const skills = parseListOrBool(ctx, "skills", input.skills);
	const extensions = parseListOrBool(ctx, "extensions", input.extensions);
	// Resolved before the tier and the skills: with several bad values, the extensions one is the error.
	const extensionPaths = Array.isArray(extensions) ? extensions.map((item) => resolveExtension(item, ctx)) : [];
	// R1: the child carries this extension — injected (`false`), inherited (`true`), or named by the list itself (D1: this very file, through a symlink too).
	const carriesSelf = !Array.isArray(extensions) || (!!ctx.selfExtension && extensionPaths.some((p) => samePath(p, ctx.selfExtension)));
	const contextFiles = parseBool(ctx, "contextFiles", input.contextFiles);
	const appendSystemPrompt = input.appendSystemPrompt === undefined ? undefined : parseText(ctx, "appendSystemPrompt", input.appendSystemPrompt);
	const spec = resolveTierSpec(parseTierInput(ctx, input), input.tiers);
	const skillPaths = Array.isArray(skills) ? skills.map((item) => resolveSkill(item, ctx)) : undefined;

	const args: string[] = [];
	if (skills !== true) {
		args.push("--no-skills");
		for (const p of skillPaths ?? []) args.push("--skill", p);
	}
	if (extensions !== true) {
		args.push("--no-extensions");
		const loaded: string[] = [];
		const add = (p: string): void => {
			if (!loaded.some((q) => samePath(q, p))) loaded.push(p);
		};
		for (const p of extensionPaths) add(p);
		// D1 (NUT-63): only when the caller names nothing — a list is the whole truth.
		if (extensions === false) {
			const stateExt = stateExtensionPath(ctx.agentDir);
			if (existsSync(stateExt)) add(stateExt);
			if (ctx.selfExtension && existsSync(ctx.selfExtension)) add(ctx.selfExtension);
		}
		for (const p of loaded) args.push("-e", p);
	}
	if (contextFiles === false) args.push("--no-context-files");
	// pi decides whether it is a file on disk (its contents) or literal text
	if (appendSystemPrompt !== undefined) args.push("--append-system-prompt", appendSystemPrompt);
	args.push(...tierArgs(spec));
	// The allowlist replaces pi's selection: names or patterns, comma-separated.
	const tools = parseTools(ctx, input.tools);
	if (tools !== undefined) args.push("--tools", tools.join(","));
	return { args, carriesSelf };
}

/**
 * NUT-187: the argv with the file the prompt text was written to in place of the text — the one value
 * `--append-system-prompt` carries, nothing else moves. The flag is in the argv or the call is a bug: herdr
 * refuses a multi-line argument in a worktree pane ("cannot be encoded safely for the target shell"), and pi
 * reads a path as the file's content.
 */
export function withPromptFile(args: readonly string[], path: string): string[] {
	const at = args.indexOf("--append-system-prompt");
	if (at < 0 || at + 1 >= args.length) throw new Error(`withPromptFile: --append-system-prompt is not in the argv (${args.join(" ")})`);
	return [...args.slice(0, at + 1), path, ...args.slice(at + 2)];
}
