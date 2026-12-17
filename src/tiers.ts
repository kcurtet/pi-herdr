/**
 * Niveles de agente (tier): frontier / standard / fast → flags de modelo y
 * thinking para el pi despachado.
 *
 * Sin ids de modelo en el código: el mapa vive en config (`tiers` en
 * pi-dispatch.json) sobre un builtin que solo fija thinking. El catálogo de
 * pi expone cost/contextWindow/rank pero ningún orden de capacidad, así que
 * «el más capaz» no puede derivarse sin lista fija — lo decide quien configura.
 */
export const TIERS = ["frontier", "standard", "fast"] as const;
export type Tier = (typeof TIERS)[number];

/** Los mismos niveles que `pi --thinking`. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Lo que un tier (o un param explícito) fija del agente. Ausente = default de pi. */
export interface TierSpec {
	model?: string;
	thinking?: ThinkingLevel;
}

export type TierMap = Record<Tier, TierSpec>;
/** Lo que el usuario escribe en config: cualquier tier, cualquier campo. */
export type TierOverrides = Partial<Record<Tier, Partial<TierSpec>>>;

export const BUILTIN_TIERS: TierMap = {
	// high (no xhigh/max): pi solo ofrece los superiores si el modelo los declara
	frontier: { thinking: "high" },
	// sin flags = comportamiento histórico del dispatch
	standard: {},
	fast: { thinking: "low" },
};

export function isThinkingLevel(v: unknown): v is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(v as string);
}

/** Config del usuario sobre builtin, campo a campo (setear `fast.model` conserva su thinking builtin). */
export function mergeTiers(builtin: TierMap, overrides?: TierOverrides): TierMap {
	const out = {} as TierMap;
	for (const tier of TIERS) {
		out[tier] = {
			model: overrides?.[tier]?.model ?? builtin[tier].model,
			thinking: overrides?.[tier]?.thinking ?? builtin[tier].thinking,
		};
	}
	return out;
}

/** Explícito (param) > tier > nada. Sin tier seleccionado los explícitos van solos. */
export function resolveTierSpec(input: { tier?: Tier; model?: string; thinking?: ThinkingLevel }, tiers: TierMap): TierSpec {
	if (input.tier !== undefined && !tiers[input.tier]) {
		throw new Error(`pi-dispatch: tier desconocido "${input.tier}" — válidos: ${TIERS.join(", ")}`);
	}
	const fromTier = input.tier === undefined ? {} : tiers[input.tier];
	return {
		model: input.model ?? fromTier.model,
		thinking: input.thinking ?? fromTier.thinking,
	};
}

/** Flags CLI en el orden `--model X --thinking Y`; vacío si no hay nada. */
export function tierArgs(spec: TierSpec): string[] {
	const args: string[] = [];
	if (spec.model !== undefined) args.push("--model", spec.model);
	if (spec.thinking !== undefined) args.push("--thinking", spec.thinking);
	return args;
}
