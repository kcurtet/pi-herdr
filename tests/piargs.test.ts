import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPromptFile, buildPiArgs, listExtensionNames, listSkillNames, stateExtensionPath, type PiArgsContext, type PiFlagsInput } from "../src/piargs.ts";
import { BUILTIN_TIERS, effectiveTiers } from "../src/tiers.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A temporary pi layout: agent dir (skills, extensions, settings.json, git/, npm/), home, cwd, and this extension's entry. */
interface Layout extends PiArgsContext {
	home: string;
	cwd: string;
	stateExt: string;
	skill: (name: string) => string;
	ext: (name: string) => string;
}

function layout(opts: { stateExt?: boolean; self?: boolean } = {}): Layout {
	const base = mkdtempSync(join(tmpdir(), "herdr39-args-"));
	tmpDirs.push(base);
	const ctx = { agentDir: join(base, "agent"), home: join(base, "home"), cwd: join(base, "cwd"), selfExtension: join(base, "pi-herdr", "index.ts"), stateExt: "" };
	ctx.stateExt = stateExtensionPath(ctx.agentDir);
	mkdirSync(join(ctx.agentDir, "skills", "a"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "skills", "a", "SKILL.md"), "---\nname: a\n---\na");
	writeFileSync(join(ctx.agentDir, "skills", "b.md"), "b");
	mkdirSync(join(ctx.home, ".agents", "skills", "c"), { recursive: true });
	writeFileSync(join(ctx.home, ".agents", "skills", "c", "SKILL.md"), "c");
	writeFileSync(join(ctx.home, ".agents", "skills", "d.md"), "d");
	mkdirSync(join(ctx.agentDir, "extensions"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "extensions", "loc.ts"), "// loc");
	mkdirSync(join(ctx.agentDir, "extensions", "pkg"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "extensions", "pkg", "package.json"), JSON.stringify({ pi: { extensions: ["./src/entry.ts"] } }));
	mkdirSync(join(ctx.agentDir, "extensions", "pkg", "src"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "extensions", "pkg", "src", "entry.ts"), "// entry");
	mkdirSync(join(ctx.agentDir, "extensions", "with-index"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "extensions", "with-index", "index.ts"), "// index");
	writeFileSync(join(ctx.agentDir, "settings.json"), JSON.stringify({ extensions: [join(base, "elsewhere", "named.ts")], packages: ["npm:@scope/thing@1.2.3", "npm:plain", "git:github.com/kcurtet/pi-monitor"] }));
	mkdirSync(join(ctx.agentDir, "git", "github.com", "kcurtet", "pi-monitor"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "git", "github.com", "kcurtet", "pi-monitor", "package.json"), JSON.stringify({ pi: { extensions: ["./index.ts"] } }));
	writeFileSync(join(ctx.agentDir, "git", "github.com", "kcurtet", "pi-monitor", "index.ts"), "// monitor");
	mkdirSync(join(ctx.agentDir, "npm", "node_modules", "@scope", "thing"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "npm", "node_modules", "@scope", "thing", "package.json"), JSON.stringify({ pi: { extensions: ["./lib/main.js"] } }));
	mkdirSync(join(ctx.agentDir, "npm", "node_modules", "@scope", "thing", "lib"), { recursive: true });
	writeFileSync(join(ctx.agentDir, "npm", "node_modules", "@scope", "thing", "lib", "main.js"), "// thing");
	mkdirSync(ctx.cwd, { recursive: true });
	mkdirSync(join(ctx.cwd, "rel-skill"), { recursive: true });
	writeFileSync(join(ctx.cwd, "rel-skill", "SKILL.md"), "rel");
	mkdirSync(join(base, "elsewhere"), { recursive: true });
	writeFileSync(join(base, "elsewhere", "named.ts"), "// named");
	if (opts.stateExt) writeFileSync(ctx.stateExt, "// state");
	if (opts.self) {
		mkdirSync(join(base, "pi-herdr"), { recursive: true });
		writeFileSync(ctx.selfExtension, "// herdr-tools");
	}
	return { ...ctx, skill: (name: string) => join(ctx.agentDir, "skills", name), ext: (name: string) => join(ctx.agentDir, "extensions", name) };
}

/** Builtins + the tiers from the config (none): what dispatch hands over after the merge. */
function flags(over: Partial<PiFlagsInput> = {}): PiFlagsInput {
	return { skills: false, extensions: false, contextFiles: false, tiers: effectiveTiers(), ...over };
}

const args = (input: PiFlagsInput, ctx: PiArgsContext): string[] => buildPiArgs(input, ctx).args;

describe("buildPiArgs: builtins and the two injected extensions", () => {
	it("defaults → --no-skills --no-extensions + state integration + this extension + --no-context-files", () => {
		const ctx = layout({ stateExt: true, self: true });
		expect(args(flags(), ctx)).toEqual(["--no-skills", "--no-extensions", "-e", ctx.stateExt, "-e", ctx.selfExtension, "--no-context-files"]);
	});
	it("state integration missing on disk → not injected; this extension's entry missing → not injected either", () => {
		const ctx = layout();
		expect(args(flags(), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
		const onlySelf = layout({ self: true });
		expect(args(flags(), onlySelf)).toEqual(["--no-skills", "--no-extensions", "-e", onlySelf.selfExtension, "--no-context-files"]);
		const onlyState = layout({ stateExt: true });
		expect(args(flags(), onlyState)).toEqual(["--no-skills", "--no-extensions", "-e", onlyState.stateExt, "--no-context-files"]);
	});
	it("contextFiles true → no flag (pi discovers AGENTS.md natively)", () => {
		const ctx = layout();
		expect(args(flags({ contextFiles: true }), ctx)).toEqual(["--no-skills", "--no-extensions"]);
	});
});

describe("buildPiArgs: skills", () => {
	it("true → native discovery, no skills flags at all", () => {
		const ctx = layout({ stateExt: true });
		expect(args(flags({ skills: true }), ctx)).toEqual(["--no-extensions", "-e", ctx.stateExt, "--no-context-files"]);
	});
	it("list → --no-skills + one --skill per item, resolved: pi's dir (SKILL.md), ~/.agents/skills, bare .md, a path, a relative path (orchestrator's cwd), ~/…", () => {
		const ctx = layout();
		expect(args(flags({ skills: ["a", "c", "b", "d"] }), ctx)).toEqual([
			"--no-skills",
			"--skill",
			ctx.skill("a/SKILL.md"),
			"--skill",
			join(ctx.home, ".agents", "skills", "c", "SKILL.md"),
			"--skill",
			ctx.skill("b.md"),
			"--skill",
			join(ctx.home, ".agents", "skills", "d.md"),
			"--no-extensions",
			"--no-context-files",
		]);
		const absolute = join(ctx.cwd, "rel-skill");
		writeFileSync(join(ctx.home, "tilde.md"), "t");
		expect(args(flags({ skills: [absolute, "./rel-skill", "~/tilde.md"] }), ctx).slice(0, 7)).toEqual(["--no-skills", "--skill", absolute, "--skill", absolute, "--skill", join(ctx.home, "tilde.md")]);
	});
	it("[] → explicitly none: --no-skills alone", () => {
		expect(args(flags({ skills: [] }), layout())).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
	});
	it("unknown name → error naming it and the available ones; a missing path → error with the resolved path", () => {
		const ctx = layout();
		expect(() => args(flags({ skills: ["zzz"] }), ctx)).toThrow(/^herdr-tools: herdr_launch skills — "zzz" no encontrada \(buscada en .*\/agent\/skills, .*\/home\/\.agents\/skills\) — disponibles: a, b, c, d; o pasa un path$/);
		expect(() => args(flags({ skills: ["./nope"] }), ctx)).toThrow(/herdr_launch skills — path inexistente: \.\/nope \(.*\/cwd\/nope\)$/);
	});
	it("bad shape → error saying what is accepted", () => {
		expect(() => args(flags({ skills: 3 }), layout())).toThrow('herdr-tools: herdr_launch skills — debe ser true, false o una lista de nombres (recibido 3)');
		expect(() => args(flags({ skills: ["ok", ""] }), layout())).toThrow('herdr-tools: herdr_launch skills — debe ser true, false o una lista de nombres (recibido ["ok",""])');
	});
});

describe("buildPiArgs: extensions", () => {
	it("true → native discovery, NOTHING injected (not even the herdr integrations)", () => {
		const ctx = layout({ stateExt: true, self: true });
		expect(args(flags({ extensions: true }), ctx)).toEqual(["--no-skills", "--no-context-files"]);
	});
	it("list → --no-extensions + one -e per item, resolved every way pi finds them, and NOTHING else (D1: the list is the whole truth)", () => {
		const ctx = layout({ stateExt: true, self: true });
		expect(args(flags({ extensions: ["loc", "builtin:x", "pkg", "with-index", "kcurtet/pi-monitor", "thing", "named", ctx.ext("loc.ts")] }), ctx)).toEqual([
			"--no-skills",
			"--no-extensions",
			"-e",
			ctx.ext("loc.ts"),
			"-e",
			"builtin:x",
			"-e",
			ctx.ext("pkg/src/entry.ts"),
			"-e",
			ctx.ext("with-index/index.ts"),
			"-e",
			join(ctx.agentDir, "git", "github.com", "kcurtet", "pi-monitor", "index.ts"),
			"-e",
			join(ctx.agentDir, "npm", "node_modules", "@scope", "thing", "lib", "main.js"),
			"-e",
			join(ctx.agentDir, "..", "elsewhere", "named.ts"),
			"--no-context-files",
		]);
	});
	// The installed package is never appended behind a dev build: pi refuses a tool registered twice (NUT-63).
	it("a list that does not name this extension (even with the installed one on disk) → only the list; [] → --no-extensions alone, nothing injected", () => {
		const ctx = layout({ stateExt: true, self: true });
		expect(args(flags({ extensions: ["loc"] }), ctx)).toEqual(["--no-skills", "--no-extensions", "-e", ctx.ext("loc.ts"), "--no-context-files"]);
		expect(args(flags({ extensions: [] }), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
	});
	it("carriesSelf: true when the list names this very file — by path or through a symlink —, false when it names anything else (D1: the trailer follows the list)", () => {
		const ctx = layout({ stateExt: true, self: true });
		symlinkSync(ctx.selfExtension, join(ctx.agentDir, "extensions", "herdr-tools.ts"));
		expect(buildPiArgs(flags({ extensions: [ctx.selfExtension] }), ctx).carriesSelf).toBe(true);
		expect(buildPiArgs(flags({ extensions: ["herdr-tools"] }), ctx).carriesSelf).toBe(true);
		expect(buildPiArgs(flags({ extensions: [ctx.stateExt, "herdr-tools"] }), ctx).carriesSelf).toBe(true);
		expect(buildPiArgs(flags({ extensions: ["loc"] }), ctx).carriesSelf).toBe(false);
		expect(buildPiArgs(flags({ extensions: [] }), ctx).carriesSelf).toBe(false);
		// Without a list the child carries it: injected (`false`) or inherited (`true`).
		expect(buildPiArgs(flags(), ctx).carriesSelf).toBe(true);
		expect(buildPiArgs(flags({ extensions: true }), ctx).carriesSelf).toBe(true);
	});
	it("the list naming the state integration or this extension (by path or through a symlink) → only because it asks for them, once", () => {
		const ctx = layout({ stateExt: true, self: true });
		symlinkSync(ctx.selfExtension, join(ctx.agentDir, "extensions", "herdr-tools.ts"));
		const list = [ctx.stateExt, "herdr-tools"];
		const out = args(flags({ extensions: list }), ctx);
		expect(out).toEqual(["--no-skills", "--no-extensions", "-e", ctx.stateExt, "-e", join(ctx.agentDir, "extensions", "herdr-tools.ts"), "--no-context-files"]);
		expect(out.filter((a) => a === ctx.stateExt)).toHaveLength(1);
	});
	it("validation precedence: the extensions resolve before the tier and the skills — with all three bad, the error is the extensions'; then the tier, then the skills", () => {
		const ctx = layout();
		expect(() => args(flags({ extensions: ["zzz"], skills: ["zzz"], tier: "turbo" }), ctx)).toThrow(/^herdr-tools: herdr_launch extensions — "zzz" no encontrada/);
		expect(() => args(flags({ extensions: ["loc"], skills: ["zzz"], tier: "turbo" }), ctx)).toThrow(/^herdr-tools: herdr_launch tier — "turbo" desconocido/);
		expect(() => args(flags({ extensions: ["loc"], skills: ["zzz"] }), ctx)).toThrow(/^herdr-tools: herdr_launch skills — "zzz" no encontrada/);
	});
	it("unknown name → error naming it and the installed ones; a directory without entry → error", () => {
		const ctx = layout();
		expect(() => args(flags({ extensions: ["zzz"] }), ctx)).toThrow(
			/^herdr-tools: herdr_launch extensions — "zzz" no encontrada \(buscada en .*\/agent\/extensions, settings\.json y .*\/agent\/git\) — disponibles: loc, named, pi-monitor, pkg, plain, thing, with-index; o pasa un path$/,
		);
		mkdirSync(join(ctx.agentDir, "extensions", "empty"), { recursive: true });
		expect(() => args(flags({ extensions: ["empty"] }), ctx)).toThrow(/herdr_launch extensions — "empty" \(.*\/extensions\/empty\) no tiene entrada: se esperaba package\.json con pi\.extensions o index\.ts$/);
	});
	it("bad shape → error", () => {
		expect(() => args(flags({ extensions: "loc" }), layout())).toThrow('herdr-tools: herdr_launch extensions — debe ser true, false o una lista de nombres (recibido "loc")');
	});
});

describe("buildPiArgs: appendSystemPrompt, tier, model, thinking", () => {
	it("appendSystemPrompt → --append-system-prompt <texto> after the context flag (pi decides file vs text)", () => {
		const ctx = layout();
		expect(args(flags({ appendSystemPrompt: "sé breve" }), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files", "--append-system-prompt", "sé breve"]);
		expect(args(flags({ appendSystemPrompt: "sé breve", contextFiles: true }), ctx)).toEqual(["--no-skills", "--no-extensions", "--append-system-prompt", "sé breve"]);
	});
	it("appendSystemPrompt vacío → error; no boolean contextFiles → error", () => {
		expect(() => args(flags({ appendSystemPrompt: "  " }), layout())).toThrow("herdr-tools: herdr_launch appendSystemPrompt — vacío — quítalo o da un valor");
		expect(() => args(flags({ contextFiles: "true" }), layout())).toThrow('herdr-tools: herdr_launch contextFiles — debe ser true o false (recibido "true")');
	});
	it("tier fast → --thinking low (the builtin); frontier + explicit model → the explicit model, the tier's thinking; explicit thinking wins field by field", () => {
		const ctx = layout();
		expect(args(flags({ tier: "fast" }), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files", "--thinking", "low"]);
		expect(args(flags({ tier: "frontier", model: "openai/gpt-6-sol" }), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files", "--model", "openai/gpt-6-sol", "--thinking", "high"]);
		expect(args(flags({ tier: "frontier", model: "openai/gpt-6-sol", thinking: "off" }), ctx).slice(-4)).toEqual(["--model", "openai/gpt-6-sol", "--thinking", "off"]);
		expect(args(flags({ tier: "standard" }), ctx)).toEqual(["--no-skills", "--no-extensions", "--no-context-files"]);
	});
	it("model/thinking without tier → alone; the tiers a tier resolves against are the builtin constants (no config file, #65)", () => {
		const ctx = layout();
		expect(args(flags({ thinking: "medium" }), ctx).slice(-2)).toEqual(["--thinking", "medium"]);
		expect(effectiveTiers()).toEqual(BUILTIN_TIERS);
		expect(args(flags({ tier: "fast" }), ctx).slice(-2)).toEqual(["--thinking", "low"]);
	});
	it("tier/thinking outside the lists, model empty → error naming the valid values", () => {
		const ctx = layout();
		expect(() => args(flags({ tier: "turbo" }), ctx)).toThrow('herdr-tools: herdr_launch tier — "turbo" desconocido — válidos: frontier|standard|fast');
		expect(() => args(flags({ thinking: "ultra" }), ctx)).toThrow('herdr-tools: herdr_launch thinking — "ultra" fuera de lista — válidos: off|minimal|low|medium|high|xhigh|max');
		expect(() => args(flags({ model: "" }), ctx)).toThrow("herdr-tools: herdr_launch model — vacío — quítalo o da un valor");
	});
	it("full order: skills → extensions → context → append → model → thinking (a list of extensions: nothing injected behind it, D1)", () => {
		const ctx = layout({ stateExt: true, self: true });
		expect(args(flags({ skills: ["a"], extensions: ["loc"], appendSystemPrompt: "x", tier: "fast", model: "m" }), ctx)).toEqual([
			"--no-skills",
			"--skill",
			ctx.skill("a/SKILL.md"),
			"--no-extensions",
			"-e",
			ctx.ext("loc.ts"),
			"--no-context-files",
			"--append-system-prompt",
			"x",
			"--model",
			"m",
			"--thinking",
			"low",
		]);
	});

	// NUT-187: every prompt text reaches the child as a file — the one value the flag carries is swapped for the file's path, nothing else moves.
	it("withPromptFile: the value after --append-system-prompt becomes the path, in place; without the flag it is a bug", () => {
		expect(withPromptFile(["--no-skills", "--no-context-files", "--append-system-prompt", "a\nb", "--thinking", "low"], "/p/w1:p2.txt")).toEqual(["--no-skills", "--no-context-files", "--append-system-prompt", "/p/w1:p2.txt", "--thinking", "low"]);
		expect(() => withPromptFile(["--no-skills"], "/p/x.txt")).toThrow(/--append-system-prompt/);
	});
});

describe("names for the lists and the completions", () => {
	it("listSkillNames: pi's dir and ~/.agents/skills, SKILL.md dirs and bare .md, sorted, without duplicates", () => {
		const ctx = layout();
		writeFileSync(join(ctx.home, ".agents", "skills", "a.md"), "dup name across dirs is still one name");
		expect(listSkillNames(ctx)).toEqual(["a", "b", "c", "d"]);
	});
	it("listExtensionNames: extensions dir (without the state integration), settings extensions[] and packages[], sorted", () => {
		const ctx = layout({ stateExt: true });
		expect(listExtensionNames(ctx)).toEqual(["loc", "named", "pi-monitor", "pkg", "plain", "thing", "with-index"]);
	});
});
