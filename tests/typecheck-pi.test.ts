import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTsconfig, compareVersions, findInstallDir, runTypecheck } from "../scripts/typecheck-pi.mjs";

/** A fake pi install: `<home>/.pi/agent/install/releases/<version>/node_modules/<pkg>` with the `package.json` fields that carry the types. */
function fakeHome(versions: Record<string, Record<string, object>>): string {
	const home = mkdtempSync(join(tmpdir(), "typecheck-pi-"));
	for (const [version, packages] of Object.entries(versions)) {
		for (const [name, pkg] of Object.entries(packages)) {
			const dir = join(home, ".pi", "agent", "install", "releases", version, "node_modules", ...name.split("/"));
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
		}
	}
	homes.push(home);
	return home;
}
const homes: string[] = [];
afterAll(() => {
	for (const h of homes) rmSync(h, { recursive: true, force: true });
});

const CODING_AGENT = { name: "@earendil-works/pi-coding-agent", version: "1.12.0", types: "./dist/index.d.ts", exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } };
const TYPEBOX = { name: "typebox", version: "1.3.27", types: "./build/index.d.mts", exports: { ".": { import: "./build/index.mjs" } } };

describe("typecheck:pi — discovering the install", () => {
	it("picks the HIGHEST version under ~/.pi/agent/install/releases (semver, not lexicographic), ignoring dirs without node_modules", () => {
		const home = fakeHome({ "1.9.0": { "@earendil-works/pi-coding-agent": CODING_AGENT, typebox: TYPEBOX }, "1.12.0": { "@earendil-works/pi-coding-agent": CODING_AGENT }, "1.10.1": { "@earendil-works/pi-coding-agent": CODING_AGENT, typebox: TYPEBOX } });
		mkdirSync(join(home, ".pi", "agent", "install", "releases", "9.0.0"), { recursive: true }); // no node_modules: not an install
		expect(findInstallDir({ home })).toBe(join(home, ".pi", "agent", "install", "releases", "1.12.0"));
	});

	it("PI_INSTALL_DIR wins over the discovery, and must hold a node_modules", () => {
		const home = fakeHome({ "1.12.0": { "@earendil-works/pi-coding-agent": CODING_AGENT } });
		const other = fakeHome({ "1.4.0": { "@earendil-works/pi-coding-agent": CODING_AGENT } });
		expect(findInstallDir({ home, env: { PI_INSTALL_DIR: join(other, ".pi", "agent", "install", "releases", "1.4.0") } })).toBe(join(other, ".pi", "agent", "install", "releases", "1.4.0"));
		expect(() => findInstallDir({ home, env: { PI_INSTALL_DIR: home } })).toThrow(/PI_INSTALL_DIR .* has no node_modules/);
	});

	it("a relative PI_INSTALL_DIR is resolved against the cwd, never returned as given (under a /tmp tsconfig it would miss the mapping and silently fall back to the repo's own types)", () => {
		const home = fakeHome({});
		const installDir = join(fakeHome({ "1.4.0": { "@earendil-works/pi-coding-agent": CODING_AGENT } }), ".pi", "agent", "install", "releases", "1.4.0");
		const relativeDir = relative(process.cwd(), installDir);
		expect(relativeDir.startsWith("..")).toBe(true); // the fixture really is a relative path from here
		expect(findInstallDir({ home, env: { PI_INSTALL_DIR: relativeDir } })).toBe(installDir);
	});

	it("fails with a clear message when there is no install at all", () => {
		const home = fakeHome({});
		expect(() => findInstallDir({ home })).toThrow(/no pi install found .*PI_INSTALL_DIR/);
	});

	it("a node_modules WITHOUT @earendil-works/pi-coding-agent is not a pi install (given or discovered): same clear style, no raw ENOENT later", () => {
		const home = fakeHome({ "1.12.0": { typebox: TYPEBOX } }); // some node_modules, no pi in it
		expect(() => findInstallDir({ home })).toThrow(/no pi install found .*PI_INSTALL_DIR/);
		const bare = fakeHome({ "1.12.0": { typebox: TYPEBOX } });
		const dir = join(bare, ".pi", "agent", "install", "releases", "1.12.0");
		expect(() => findInstallDir({ home, env: { PI_INSTALL_DIR: dir } })).toThrow(/is not a pi install .*PI_INSTALL_DIR|not a pi install/);
	});

	it("compareVersions orders semver numerically", () => {
		expect(["1.9.0", "1.12.0", "1.10.1"].sort(compareVersions)).toEqual(["1.9.0", "1.10.1", "1.12.0"]);
	});
});

describe("typecheck:pi — the temporary tsconfig", () => {
	it("extends the repo's tsconfig and maps each pi package to its types entry (exports['.'].types, else top-level types), absolute paths; a package the install lacks is skipped", () => {
		const home = fakeHome({ "1.12.0": { "@earendil-works/pi-coding-agent": CODING_AGENT, typebox: TYPEBOX } });
		const installDir = findInstallDir({ home });
		const config = buildTsconfig({ repo: "/repo", installDir, packages: ["@earendil-works/pi-coding-agent", "typebox", "@earendil-works/pi-tui"] });
		expect(config.extends).toBe("/repo/tsconfig.json");
		expect(config.include).toEqual(["/repo/index.ts", "/repo/src", "/repo/tests"]);
		expect(config.compilerOptions.paths).toEqual({
			"@earendil-works/pi-coding-agent": [join(installDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.d.ts")],
			typebox: [join(installDir, "node_modules", "typebox", "build", "index.d.mts")],
		});
	});

	it("a package with no types anywhere is an error, not a silent skip", () => {
		const home = fakeHome({ "1.12.0": { "@earendil-works/pi-coding-agent": CODING_AGENT, typebox: { name: "typebox", version: "1.0.0", main: "./index.js" } } });
		expect(() => buildTsconfig({ repo: "/repo", installDir: findInstallDir({ home }), packages: ["typebox"] })).toThrow(/typebox .* declares no types/);
	});
});

describe("typecheck:pi — against the real install", () => {
	/** The repo this file lives in (tests/..): independent of the launch directory. */
	const repo = dirname(dirname(fileURLToPath(import.meta.url)));
	/** An install exists only if the script's own discovery finds one (an empty releases/ dir is none). */
	const hasInstall = (() => {
		try {
			findInstallDir();
			return true;
		} catch {
			return false;
		}
	})();
	it.skipIf(!hasInstall)("exits 0 on this tree (the repo typechecks against the installed pi)", async () => {
		const result = await runTypecheck({ repo });
		expect(result).toMatchObject({ exitCode: 0 });
		expect(result.stdout).toContain("typecheck:pi");
	}, 120_000); // unconditional: tsc on this tree takes seconds alone and far more beside other runs; the bound only names a hang
});

describe("typecheck:pi — the temporary tsconfig on a signal", () => {
	const repo = dirname(dirname(fileURLToPath(import.meta.url)));
	const hasInstall = (() => {
		try {
			findInstallDir();
			return true;
		} catch {
			return false;
		}
	})();
	/** The `typecheck-pi-*` dirs of the temp dir created after `since`. */
	const tempDirsSince = (since: number) => readdirSync(tmpdir()).filter((n) => n.startsWith("typecheck-pi-")).map((n) => join(tmpdir(), n)).filter((p) => statSync(p).mtimeMs >= since);

	it.skipIf(!hasInstall)("SIGINT while tsc runs: the script dies with 130 and the temporary tsconfig is gone", async () => {
		const since = Date.now() - 1000;
		const child = spawn(process.execPath, [join(repo, "scripts", "typecheck-pi.mjs"), ], { cwd: repo, stdio: "ignore" });
		// Let the script create its temp dir (tsc is still starting: the typecheck of this tree takes seconds).
		await new Promise<void>((resolve, reject) => {
			const until = Date.now() + 10_000;
			const poll = () => {
				if (tempDirsSince(since).length > 0) return resolve();
				if (Date.now() > until) return reject(new Error("the script created no temp tsconfig"));
				setTimeout(poll, 20); // unconditional: the 20 ms step of the poll above, not a wait for something
			};
			poll();
		});
		const dirs = tempDirsSince(since);
		child.kill("SIGINT");
		const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
		expect(code).toBe(130);
		expect(dirs.every((d) => !existsSync(d))).toBe(true);
	}, 60_000); // unconditional: only a bound on tsc's start under load
});
