import { describe, expect, it } from "vitest";
import { BUILTIN_TIERS, THINKING_LEVELS, TIERS, effectiveTiers, isThinkingLevel, isTier, resolveTierSpec, tierArgs, type TierMap } from "../src/tiers.ts";

describe("tiers — builtin map", () => {
	it("standard = no flags; frontier/fast only fix thinking, NO model", () => {
		expect(BUILTIN_TIERS).toEqual({ frontier: { thinking: "high" }, standard: {}, fast: { thinking: "low" } });
	});
	it("builtin without model ids: each tier only emits --thinking (or nothing)", () => {
		expect(tierArgs(BUILTIN_TIERS.standard)).toEqual([]);
		expect(tierArgs(BUILTIN_TIERS.frontier)).toEqual(["--thinking", "high"]);
		expect(tierArgs(BUILTIN_TIERS.fast)).toEqual(["--thinking", "low"]);
	});
	it("model + thinking → --model before --thinking; empty spec → []", () => {
		expect(tierArgs({ model: "zai/glm-5.4", thinking: "high" })).toEqual(["--model", "zai/glm-5.4", "--thinking", "high"]);
		expect(tierArgs({})).toEqual([]);
	});
	it("tiers and levels = those of the pi CLI (pi --help 1.12.0)", () => {
		expect(TIERS).toEqual(["frontier", "standard", "fast"]);
		expect(THINKING_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(isTier("fast")).toBe(true);
		expect(isTier("turbo")).toBe(false);
		expect(isThinkingLevel("xhigh")).toBe(true);
		expect(isThinkingLevel("ultra")).toBe(false);
	});
});

describe("effectiveTiers — the builtin, nothing else (#65: no config file)", () => {
	it("is the builtin map, field by field, and a fresh copy each call", () => {
		expect(effectiveTiers()).toEqual(BUILTIN_TIERS);
		expect(effectiveTiers()).not.toBe(BUILTIN_TIERS);
		expect(effectiveTiers().fast).toEqual({ thinking: "low" });
	});
});

describe("resolveTierSpec — explicit > tier > nothing", () => {
	const tiers: TierMap = { ...BUILTIN_TIERS, fast: { model: "zai/glm-5.3-flash", thinking: "low" }, frontier: { model: "zai/glm-5.4", thinking: "high" } };

	it("no tier nor explicit values → empty spec (same args as without tier)", () => {
		expect(resolveTierSpec({}, tiers)).toEqual({});
		expect(tierArgs(resolveTierSpec({}, tiers))).toEqual([]);
	});
	it("tier → its spec from the map it is given", () => {
		expect(resolveTierSpec({ tier: "fast" }, tiers)).toEqual({ model: "zai/glm-5.3-flash", thinking: "low" });
		expect(resolveTierSpec({ tier: "frontier" }, tiers)).toEqual({ model: "zai/glm-5.4", thinking: "high" });
		expect(resolveTierSpec({ tier: "standard" }, tiers)).toEqual({});
	});
	it("explicit model/thinking win FIELD BY FIELD over the tier", () => {
		expect(resolveTierSpec({ tier: "fast", model: "openai/gpt-6-sol", thinking: "off" }, tiers)).toEqual({ model: "openai/gpt-6-sol", thinking: "off" });
		expect(resolveTierSpec({ tier: "fast", thinking: "off" }, tiers)).toEqual({ model: "zai/glm-5.3-flash", thinking: "off" });
		expect(resolveTierSpec({ tier: "fast", model: "openai/gpt-6-sol" }, tiers)).toEqual({ model: "openai/gpt-6-sol", thinking: "low" });
		// frontier + explicit model (acceptance #39): the explicit model, the tier's thinking
		expect(resolveTierSpec({ tier: "frontier", model: "openai/gpt-6-sol" }, effectiveTiers())).toEqual({ model: "openai/gpt-6-sol", thinking: "high" });
	});
	it("explicit values without tier → those flags alone", () => {
		expect(resolveTierSpec({ model: "zai/glm-5.4" }, tiers)).toEqual({ model: "zai/glm-5.4" });
		expect(resolveTierSpec({ thinking: "medium" }, tiers)).toEqual({ thinking: "medium" });
	});
});
