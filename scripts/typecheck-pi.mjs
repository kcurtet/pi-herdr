#!/usr/bin/env node
/**
 * `npm run typecheck:pi` (#43): typechecks `index.ts`, `src/` and `tests/` against the REAL installed pi
 * (today 1.12.0) instead of the devDependency (`@earendil-works/pi-coding-agent` 1.4.0, whose API differs).
 *
 * How: a temporary tsconfig that extends the repo's `tsconfig.json` and redirects the pi packages through
 * `paths` to the types entry each package declares in the install (`exports["."].types`, else its top-level
 * `types`). With absolute paths this works under `moduleResolution: nodenext`, and the install's own `.d.ts`
 * files resolve their dependencies (`pi-ai`, `pi-agent-core`, …) from where they live. The repo's
 * `@types/node` stays the one in use (`typeRoots`), since the temp file lives outside the repo.
 *
 * Which install: `PI_INSTALL_DIR` (the directory that holds `node_modules`), else the highest version under
 * `~/.pi/agent/install/releases`. No install: a clear message, exit 2. Otherwise the exit code is tsc's, or 130 / 143
 * when SIGINT / SIGTERM interrupts it (tsc is killed, the temporary directory removed first).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The pi packages an extension may import; those the install lacks are skipped. */
export const PI_PACKAGES = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
	"typebox",
];

/** Semver order, numeric per segment (so 1.12.0 > 1.9.0). */
export function compareVersions(a, b) {
	const segs = (v) => v.split(".").map(Number);
	const [x, y] = [segs(a), segs(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** The package that makes a directory a pi install. */
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const hasPi = (dir) => existsSync(join(dir, "node_modules", ...PI_PACKAGE.split("/"), "package.json"));
const INSTALL_HINT = "(~/.pi/agent/install/releases/<version>)";

/**
 * The pi install to typecheck against: `env.PI_INSTALL_DIR` when set (it must hold a `node_modules` with pi in it), else
 * the highest `<home>/.pi/agent/install/releases/<version>` that does. Always absolute: a relative value would pass the
 * check (cwd-relative) and then miss the mapping in the /tmp tsconfig (resolved from there), a silent false pass.
 * Throws a clear message otherwise.
 */
export function findInstallDir({ env = process.env, home = homedir() } = {}) {
	if (env.PI_INSTALL_DIR) {
		const dir = resolve(env.PI_INSTALL_DIR);
		if (!existsSync(join(dir, "node_modules"))) throw new Error(`PI_INSTALL_DIR (${env.PI_INSTALL_DIR}) has no node_modules — it must be the install directory itself ${INSTALL_HINT}`);
		if (!hasPi(dir)) throw new Error(`PI_INSTALL_DIR (${env.PI_INSTALL_DIR}) is not a pi install — no ${PI_PACKAGE} under its node_modules; it must be the install directory itself ${INSTALL_HINT}`);
		return dir;
	}
	const releases = join(home, ".pi", "agent", "install", "releases");
	const versions = existsSync(releases)
		? readdirSync(releases)
				.filter((d) => /^\d+\.\d+\.\d+$/.test(d) && hasPi(join(releases, d)))
				.sort(compareVersions)
		: [];
	if (versions.length === 0) throw new Error(`no pi install found under ${releases} — set PI_INSTALL_DIR to the install directory ${INSTALL_HINT}`);
	return join(releases, versions.at(-1));
}

/** Where a package's types are, as an absolute path: `exports["."].types`, else its top-level `types`; `undefined` when it declares neither. */
export function typesEntry(pkgDir) {
	const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
	const dot = pkg.exports?.["."];
	const types = (dot && typeof dot === "object" ? dot.types : undefined) ?? pkg.types;
	return types ? join(pkgDir, types) : undefined;
}

/** The temporary tsconfig: the repo's own, plus `paths` for every pi package the install has. */
export function buildTsconfig({ repo, installDir, packages = PI_PACKAGES }) {
	const paths = {};
	for (const name of packages) {
		const pkgDir = join(installDir, "node_modules", ...name.split("/"));
		if (!existsSync(join(pkgDir, "package.json"))) continue;
		const entry = typesEntry(pkgDir);
		if (!entry) throw new Error(`${name} in ${installDir} declares no types (neither exports["."].types nor types)`);
		paths[name] = [entry];
	}
	return {
		extends: join(repo, "tsconfig.json"),
		compilerOptions: {
			// The temp file lives outside the repo: `types: ["node"]` must keep finding the repo's @types.
			typeRoots: [join(repo, "node_modules", "@types")],
			paths,
		},
		include: [join(repo, "index.ts"), join(repo, "src"), join(repo, "tests")],
	};
}

/**
 * Runs tsc with that config. `{ exitCode, stdout }`: tsc's output follows one line naming the install and its version.
 * A SIGINT/SIGTERM that arrives meanwhile ends the wait with 130/143 and the temporary tsconfig removed.
 */
export async function runTypecheck({ repo = process.cwd(), env = process.env, home = homedir(), packages = PI_PACKAGES } = {}) {
	const installDir = findInstallDir({ env, home });
	const version = JSON.parse(readFileSync(join(installDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8")).version;
	const header = `typecheck:pi — against pi ${version} at ${installDir}\n`;
	// tsc runs asynchronously (not spawnSync) so that a SIGINT/SIGTERM is handled while it runs: the handler kills
	// tsc, and the removal below runs before the process exits with the signal's conventional code. The handlers come
	// before the directory exists: a signal in between would otherwise kill the process with nothing to clean up — or leave it.
	const signalled = { code: 0 };
	const onSignal = (code) => {
		signalled.code = code;
		tsc?.kill();
	};
	const handlers = { SIGINT: () => onSignal(130), SIGTERM: () => onSignal(143) };
	for (const [name, handler] of Object.entries(handlers)) process.on(name, handler);
	let tsc;
	const dir = mkdtempSync(join(tmpdir(), "typecheck-pi-"));
	try {
		const file = join(dir, "tsconfig.json");
		writeFileSync(file, JSON.stringify(buildTsconfig({ repo, installDir, packages }), null, "\t"));
		const bin = createRequire(import.meta.url).resolve("typescript/bin/tsc");
		tsc = spawn(process.execPath, [bin, "-p", file, "--noEmit"], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		tsc.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
		tsc.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
		// One turn later: under a terminal's Ctrl+C the signal reaches tsc too, and this process's own handler must have run.
		const status = await new Promise((resolve) => tsc.on("close", (code) => setImmediate(() => resolve(code))));
		if (signalled.code) return { exitCode: signalled.code, stdout: header + `typecheck:pi: interrupted\n` };
		return { exitCode: status ?? 1, stdout: header + stdout + stderr };
	} finally {
		for (const name of Object.keys(handlers)) process.off(name, handlers[name]);
		rmSync(dir, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const result = await runTypecheck();
		process.stdout.write(result.stdout);
		// Not process.exit(): it can cut a piped stdout right after the write.
		process.exitCode = result.exitCode;
	} catch (err) {
		process.stdout.write(`typecheck:pi: ${err.message}\n`);
		process.exitCode = 2;
	}
}
