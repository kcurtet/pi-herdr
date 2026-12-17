import { describe, expect, it } from "vitest";
import { BUILTIN_TIERS, THINKING_LEVELS, TIERS, mergeTiers, resolveTierSpec, tierArgs, type TierMap } from "../src/tiers.ts";

describe("tiers — mapa builtin", () => {
	it("standard = sin flags (comportamiento histórico); frontier/fast solo fijan thinking, SIN modelo", () => {
		expect(BUILTIN_TIERS).toEqual({ frontier: { thinking: "high" }, standard: {}, fast: { thinking: "low" } });
	});
	it("builtin sin ids de modelo: cada tier solo emite --thinking (o nada)", () => {
		expect(tierArgs(BUILTIN_TIERS.standard)).toEqual([]);
		expect(tierArgs(BUILTIN_TIERS.frontier)).toEqual(["--thinking", "high"]);
		expect(tierArgs(BUILTIN_TIERS.fast)).toEqual(["--thinking", "low"]);
	});
	it("model + thinking → --model antes de --thinking; spec vacía → []", () => {
		expect(tierArgs({ model: "zai/glm-5.4", thinking: "high" })).toEqual(["--model", "zai/glm-5.4", "--thinking", "high"]);
		expect(tierArgs({})).toEqual([]);
	});
	it("tiers y niveles = los de la CLI de pi", () => {
		expect(TIERS).toEqual(["frontier", "standard", "fast"]);
		expect(THINKING_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});

describe("mergeTiers — config del usuario sobre builtin, campo a campo", () => {
	it("config ausente → builtin", () => {
		expect(mergeTiers(BUILTIN_TIERS, undefined)).toEqual(BUILTIN_TIERS);
	});
	it("model del usuario + thinking builtin conservado; el resto de tiers intactos", () => {
		const r = mergeTiers(BUILTIN_TIERS, { fast: { model: "zai/glm-5.3-flash" } });
		expect(r.fast).toEqual({ model: "zai/glm-5.3-flash", thinking: "low" });
		expect(r.frontier).toEqual({ thinking: "high" });
		expect(r.standard).toEqual({});
	});
	it("thinking del usuario pisa el builtin del tier; model explícito undefined no cuenta", () => {
		const r = mergeTiers(BUILTIN_TIERS, { fast: { thinking: "off" }, frontier: { model: undefined } });
		expect(r.fast).toEqual({ thinking: "off" });
		expect(r.frontier).toEqual({ thinking: "high" });
	});
});

describe("resolveTierSpec — explícito > tier > nada", () => {
	it("tier desconocido (runtime, fuera del schema) → error claro que lo nombra y lista los válidos", () => {
		expect(() => resolveTierSpec({ tier: "bogus" as never }, BUILTIN_TIERS)).toThrow(/tier desconocido "bogus".*frontier.*standard.*fast/);
	});

	const tiers: TierMap = mergeTiers(BUILTIN_TIERS, { fast: { model: "zai/glm-5.3-flash" }, frontier: { model: "zai/glm-5.4" } });

	it("sin tier ni explícitos → spec vacía (args idénticos a hoy)", () => {
		expect(resolveTierSpec({}, tiers)).toEqual({});
		expect(tierArgs(resolveTierSpec({}, tiers))).toEqual([]);
	});
	it("tier → su spec del mapa resuelto", () => {
		expect(resolveTierSpec({ tier: "fast" }, tiers)).toEqual({ model: "zai/glm-5.3-flash", thinking: "low" });
		expect(resolveTierSpec({ tier: "frontier" }, tiers)).toEqual({ model: "zai/glm-5.4", thinking: "high" });
	});
	it("model/thinking explícitos ganan CAMPO A CAMPO sobre el tier", () => {
		expect(resolveTierSpec({ tier: "fast", model: "openai/gpt-6-sol", thinking: "off" }, tiers)).toEqual({ model: "openai/gpt-6-sol", thinking: "off" });
		expect(resolveTierSpec({ tier: "fast", thinking: "off" }, tiers)).toEqual({ model: "zai/glm-5.3-flash", thinking: "off" });
		expect(resolveTierSpec({ tier: "fast", model: "openai/gpt-6-sol" }, tiers)).toEqual({ model: "openai/gpt-6-sol", thinking: "low" });
	});
	it("explícitos sin tier → solo esos flags", () => {
		expect(resolveTierSpec({ model: "zai/glm-5.4" }, tiers)).toEqual({ model: "zai/glm-5.4" });
		expect(resolveTierSpec({ thinking: "medium" }, tiers)).toEqual({ thinking: "medium" });
	});
});
