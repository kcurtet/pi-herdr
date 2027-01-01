/**
 * `herdr_agent` (#93, spec D26): a launch whose defaults come from a preset — one of the five that ship
 * (`presets/`) or one of the user's (`~/.pi/agent/herdr-tools/presets.json`, read on every call: no reload).
 * The preset is the whole profile; the few fields the call passes explicitly (`worktree`, `timeout`) win.
 * `skills` is the exception (NUT-171): the call's list is ADDED to the preset's — the preset's first, then the call's,
 * a name already there not repeated; a preset that inherits (`true`) keeps inheriting.
 * A role by name (NUT-199, NUT-196): with `profile` the preset keeps the launch shape — worktree, topology, label,
 * timeout, contextFiles — and yields to the role's file what the role declares: skills, extensions, thinking, model
 * and the prompt (the role's body is the prompt). The profile is then the base: the call's `skills` only narrows it,
 * checked by the launch (`profiles.ts`).
 * NUT-205: a preset names its role (`profile` in `presets/*.json` or the user's file); the call's `profile` wins over it, else the
 * preset's is the launch's. With a role the preset's `model` / `thinking` still travel — the role file is the one home of the level, so the
 * launch refuses a `thinking` other than the role's and lets the `model` override, as for a call's (`profiles.ts`).
 * Everything else — the task, `cwd`, `name`, the result, the rollback — is `herdr_launch`'s, untouched:
 * it is reached only through its argument object.
 */
import { resolve } from "node:path";

import type { HerdrClient } from "../client/herdr.ts";
import { durationError, parseDuration } from "../duration.ts";
import { HerdrToolsError } from "../errors.ts";
import { peek } from "../herdr-types.ts";
import { loadPresets, resolveLabel, type Preset, resolvePreset, userPresetsFile } from "../presets.ts";
import { readProfile } from "../profiles.ts";
import { launch, type LaunchArgs, type LaunchEnv, type LaunchResult } from "./launch.ts";

export interface AgentArgs {
	/** The preset's name: the one required field. */
	preset?: string;
	task?: string;
	taskRef?: string;
	cwd?: string;
	name?: string;
	/** Wins over the preset's `worktree`. */
	worktree?: boolean;
	/** Wins over the preset's `timeout`: a duration string (#88). */
	timeout?: string;
	/** Added to the preset's `skills` (NUT-171): never a replacement. With a `profile`, a narrowing of the role's (NUT-196). Resolved by the launch, as `herdr_launch`'s. */
	skills?: string[];
	/** NUT-199: a role by name — the preset keeps the launch shape and yields what the role declares to the role's file. NUT-205: wins over the preset's own role, which is the default. */
	profile?: string;
}

export interface AgentEnv extends LaunchEnv {
	/** The shipped presets: `presets/` in the package (`presetsDirFor`). */
	presetsDir: string;
}

/** What the launch takes: the preset's defaults with the call's explicit fields on top, `timeout` and `label` included. */
export type AgentLaunchArgs = LaunchArgs;

export async function agent(client: HerdrClient, args: AgentArgs, env: AgentEnv): Promise<LaunchResult> {
	const what = "herdr_agent preset";
	if (typeof args.preset !== "string" || args.preset.trim() === "") throw HerdrToolsError.validation(what, `the preset name is required (received ${peek(args.preset)})`);
	if (args.timeout !== undefined && parseDuration(args.timeout) === undefined) throw durationError("herdr_agent timeout", args.timeout);
	const preset = resolvePreset(args.preset, loadPresets({ dir: env.presetsDir, userFile: userPresetsFile(env.agentDir) }), what);
	// The call's role first, else the preset's (NUT-205). A blank name is not "no profile": it travels trimmed and the launch refuses it, as herdr_launch does — never a silent launch without one.
	const profile = args.profile === undefined ? preset.profile : args.profile.trim();
	// A role the preset names is checked here, naming the preset: the launch would refuse it too, but as a call's — without the file that named it.
	if (args.profile === undefined && profile !== undefined) readProfile(profile, env.agentDir, `${what} "${args.preset}"`);
	return launch(client, launchArgs(preset, args, env.cwd, profile), env, { tool: "herdr_agent" });
}

/**
 * The launch's argument object: the preset as defaults, the call's explicit fields on top — `skills` aside, which is added.
 * With a `profile` (NUT-196; the call's, else the preset's — NUT-205) the preset yields what the role declares —
 * skills, extensions and prompt: the role's file is the base, read by the launch — and keeps the launch shape; its
 * `model` and `thinking` travel for the launch to check against the role (the model overrides, the level must equal);
 * the call's `skills` then travels as given, to narrow the role's. `$project` resolves against the agent's cwd, as the launch takes it.
 */
export function launchArgs(preset: Preset, args: AgentArgs, defaultCwd: string, profile: string | undefined): AgentLaunchArgs {
	const cwd = (args.cwd ?? "").trim() || defaultCwd;
	const timeout = args.timeout ?? preset.timeout;
	// What the role declares is the role file's: the preset's lists and prompt do not reach the launch, so none wins over the profile.
	const layer = profile === undefined ? preset : { ...preset, skills: [], extensions: undefined, appendSystemPrompt: undefined };
	return {
		task: args.task,
		taskRef: args.taskRef,
		cwd: args.cwd,
		name: args.name,
		...(profile !== undefined ? { profile } : {}),
		// An omitted `extensions` is not a list: the launch's default (the injections, the trailer) applies.
		...(layer.extensions === undefined ? {} : { extensions: layer.extensions }),
		skills: profile === undefined ? unionSkills(preset.skills, args.skills) : args.skills,
		contextFiles: preset.contextFiles,
		...(layer.model !== undefined ? { model: layer.model } : {}),
		...(layer.thinking !== undefined ? { thinking: layer.thinking } : {}),
		...(layer.appendSystemPrompt !== undefined ? { appendSystemPrompt: layer.appendSystemPrompt } : {}),
		topology: preset.topology,
		worktree: args.worktree ?? preset.worktree,
		...(preset.label === undefined ? {} : { label: resolveLabel(preset.label, resolve(cwd)) }),
		...(timeout === undefined ? {} : { timeout }),
	};
}

/** NUT-171: the preset's skills plus the call's, the preset's first and the call's in the order given; a name already there is not repeated. A preset that inherits (`true`) keeps inheriting: everything installed already includes the named ones. */
function unionSkills(preset: true | string[], call: string[] | undefined): true | string[] {
	if (preset === true || call === undefined) return preset;
	return [...preset, ...call.filter((name) => !preset.includes(name))];
}
