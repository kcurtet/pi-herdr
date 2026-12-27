// #26: one rule on purpose. `tsc` accepts `const a = 1;;` and the `};;` typo has already happened twice in this repo.
// Anything else a linter has to say about this tree is reported by hand, not by `npm run lint` (see the issue).
// Every JS/TS source, the scripts and this file included (the TS parser parses JS too); `node_modules` is ignored by default.
import tseslintParser from "@typescript-eslint/parser";

export default [
	{
		files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
		languageOptions: {
			parser: tseslintParser,
			parserOptions: { ecmaVersion: "latest", sourceType: "module" },
		},
		rules: {
			"no-extra-semi": "error",
		},
	},
	{
		ignores: ["dist/**"],
	},
];
