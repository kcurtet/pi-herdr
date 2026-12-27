/**
 * A fake `herdr` binary for the `--machine` transport (#58): a node script first on PATH that
 * answers scripted command lines with a fixed stdout / stderr / exit code and logs every
 * invocation. Nothing here talks to a real herdr or to SSH.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeCliRule {
	/** Tokens this rule answers: a prefix of the invocation (`["--machine", "<id>", "api", "snapshot"]`). */
	args: readonly string[];
	stdout?: string;
	stderr?: string;
	/** Default 0. */
	exitCode?: number;
	/** Sleep before answering, to exercise deadlines. */
	delayMs?: number;
	/** Answer only the first n matching invocations; later ones fall through to the next rule (default: all). */
	times?: number;
}

export interface FakeHerdrCli {
	/** The environment to hand the extension: its PATH resolves `herdr` to the shim. */
	env: Record<string, string | undefined>;
	setRules(rules: readonly FakeCliRule[]): void;
	/** Every invocation so far, as argv tokens (without the binary name). */
	invocations(): string[][];
	close(): void;
}

const SHIM = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const logPath = process.env.FAKE_HERDR_LOG;
const before = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
fs.appendFileSync(logPath, JSON.stringify(args) + "\n");
const matches = (rule, argv) => rule.args.every((token, i) => argv[i] === token);
const seenFor = (rule) => before.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((argv) => matches(rule, argv)).length;
const rules = JSON.parse(fs.readFileSync(process.env.FAKE_HERDR_RULES, "utf8"));
const rule = rules.find((r) => matches(r, args) && (r.times === undefined || seenFor(r) < r.times));
if (!rule) {
	process.stderr.write("fake herdr: no rule for " + args.join(" ") + "\n");
	process.exit(3);
}
const answer = () => {
	if (rule.stdout) process.stdout.write(rule.stdout);
	if (rule.stderr) process.stderr.write(rule.stderr);
	process.exit(rule.exitCode ?? 0);
};
if (rule.delayMs) setTimeout(answer, rule.delayMs);
else answer();
`;

export function startFakeHerdrCli(rules: readonly FakeCliRule[] = [], baseEnv: Record<string, string | undefined> = process.env): FakeHerdrCli {
	const dir = mkdtempSync(join(tmpdir(), "fake-herdr-cli-"));
	const binDir = join(dir, "bin");
	mkdirSync(binDir);
	const rulesPath = join(dir, "rules.json");
	const logPath = join(dir, "log");
	writeFileSync(rulesPath, JSON.stringify(rules));
	writeFileSync(logPath, "");
	const shimPath = join(binDir, "herdr");
	writeFileSync(shimPath, SHIM);
	chmodSync(shimPath, 0o755);
	return {
		env: { ...baseEnv, PATH: `${binDir}:${baseEnv.PATH ?? ""}`, FAKE_HERDR_RULES: rulesPath, FAKE_HERDR_LOG: logPath },
		setRules(next) {
			writeFileSync(rulesPath, JSON.stringify(next));
		},
		invocations() {
			return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
		},
		close() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
