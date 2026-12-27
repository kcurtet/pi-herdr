/** Types of `scripts/typecheck-pi.mjs` for the tests that import it (the script itself is plain Node ESM). */
export interface TypecheckResult {
	exitCode: number;
	stdout: string;
}
export declare const PI_PACKAGES: string[];
export declare function compareVersions(a: string, b: string): number;
export declare function findInstallDir(opts?: { env?: Record<string, string | undefined>; home?: string }): string;
export declare function typesEntry(pkgDir: string): string | undefined;
export declare function buildTsconfig(opts: { repo: string; installDir: string; packages?: string[] }): {
	extends: string;
	compilerOptions: { typeRoots: string[]; paths: Record<string, string[]> };
	include: string[];
};
export declare function runTypecheck(opts?: { repo?: string; env?: Record<string, string | undefined>; home?: string; packages?: string[] }): TypecheckResult;
