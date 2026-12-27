// #26: one rule on purpose. `tsc` accepts `const a = 1;;` and the `};;` typo has already happened twice in this repo.
// Anything else a linter has to say about this tree is reported by hand, not by `npm run lint` (see the issue).
import tseslintParser from "@typescript-eslint/parser";

export default [
	{
		files: ["**/*.ts"],
		languageOptions: {
			parser: tseslintParser,
			parserOptions: { ecmaVersion: "latest", sourceType: "module" },
		},
		rules: {
			"no-extra-semi": "error",
		},
	},
	{
		ignores: ["node_modules/**", "dist/**"],
	},
];
