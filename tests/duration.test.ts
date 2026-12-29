import { describe, expect, it } from "vitest";
import { DURATION_FORMS, parseDuration } from "../src/duration.ts";

describe("parseDuration: the one parser of `timeout` (#88)", () => {
	it("a plain integer is seconds; s, m and h are the units (case-insensitive)", () => {
		expect(parseDuration("90")).toBe(90_000);
		expect(parseDuration("90s")).toBe(90_000);
		expect(parseDuration("45m")).toBe(2_700_000);
		expect(parseDuration("2h")).toBe(7_200_000);
		expect(parseDuration("45M")).toBe(2_700_000);
		expect(parseDuration("1H")).toBe(3_600_000);
	});

	it("mixed forms in the order h → m → s, with or without the last units", () => {
		expect(parseDuration("1h30m")).toBe(5_400_000);
		expect(parseDuration("1h30m10s")).toBe(5_410_000);
		expect(parseDuration("90m30s")).toBe(5_430_000);
		expect(parseDuration("2h15s")).toBe(7_215_000);
	});

	it("spaces are trimmed", () => {
		expect(parseDuration("  45m ")).toBe(2_700_000);
		expect(parseDuration("\t2h\n")).toBe(7_200_000);
	});

	it("refused: empty, a unit alone, an unknown unit, decimals, out of order, a bare number after a unit", () => {
		for (const bad of ["", "   ", "m", "h", "s", "45x", "1.5h", "30m1h", "1h30", "1h1h", "-5m", "+5m", "5 m", "0x10", "Infinity"]) {
			expect(parseDuration(bad), bad).toBeUndefined();
		}
	});

	it("refused: zero and negative durations, however written", () => {
		for (const bad of ["0", "0s", "0h0m", "00", "-0"]) {
			expect(parseDuration(bad), bad).toBeUndefined();
		}
	});

	it("refused: anything that is not a string — a bare number (the schema's union lets a number through to the handler), NaN, Infinity, null, undefined, objects, arrays, booleans", () => {
		for (const bad of [0, 45, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, {}, ["45m"], true]) {
			expect(parseDuration(bad), String(bad)).toBeUndefined();
		}
	});

	it("refused: a value too large to be a safe count of milliseconds", () => {
		expect(parseDuration("99999999999999999999")).toBeUndefined();
		expect(parseDuration("99999999999999h")).toBeUndefined();
	});

	it("the three forms the teaching error shows", () => {
		expect(DURATION_FORMS).toBe("30s, 45m or 2h");
	});
});
