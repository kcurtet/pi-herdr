/**
 * Agent tiers (spec #32 §4.2): frontier / standard / fast → the model and
 * thinking flags of the launched pi. Explicit `model` / `thinking` params win
 * field by field over the tier.
 *
 * The three tiers are plain constants (#65: no config file): the builtin that fixes
 * thinking is all there is. Explicit `model` / `thinking` params still win
 * field by field over the tier.
 */
export const TIERS = ["frontier", "standard", "fast"] as const;
export type Tier = (typeof TIERS)[number];

/** The same levels as `pi --thinking` (pi 1.12.0). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** What a tier (or an explicit param) fixes for the agent. Absent = pi's default. */
export interface TierSpec {
	model?: string;
	thinking?: ThinkingLevel;
}

export type TierMap = Record<Tier, TierSpec>;

export const BUILTIN_TIERS: TierMap = {
	// high (not xhigh/max): pi only offers the higher levels when the model declares them
	frontier: { thinking: "high" },
	// no flags = pi's defaults
	standard: {},
	fast: { thinking: "low" },
};

export function isThinkingLevel(v: unknown): v is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(v as string);
}

export function isTier(v: unknown): v is Tier {
	return (TIERS as readonly string[]).includes(v as string);
}

/** The tiers as the launch uses them: a fresh copy of the builtin (nothing is read from a config file, #65). */
export function effectiveTiers(): TierMap {
	return { ...BUILTIN_TIERS };
}

export interface TierInput {
	tier?: Tier;
	model?: string;
	thinking?: ThinkingLevel;
}

/** Explicit > tier > nothing. Without a tier the explicit values go alone. */
export function resolveTierSpec(input: TierInput, tiers: TierMap): TierSpec {
	const fromTier = input.tier === undefined ? {} : tiers[input.tier];
	return {
		model: input.model ?? fromTier.model,
		thinking: input.thinking ?? fromTier.thinking,
	};
}

/** CLI flags in the order `--model X --thinking Y`; empty when there is nothing. */
export function tierArgs(spec: TierSpec): string[] {
	const args: string[] = [];
	if (spec.model !== undefined) args.push("--model", spec.model);
	if (spec.thinking !== undefined) args.push("--thinking", spec.thinking);
	return args;
}
