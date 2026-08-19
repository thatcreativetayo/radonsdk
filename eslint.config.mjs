// @ts-check
import js from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";
import prettier from "eslint-config-prettier";

/**
 * Shared, workspace-wide ESLint config for all Radon packages.
 *
 * Intentionally lean: it catches genuine correctness/hygiene issues and defers
 * ALL formatting to Prettier (`eslint-config-prettier` disables any stylistic
 * rules that would conflict). TypeScript's own compiler handles the rest —
 * notably undefined identifiers — so `no-undef` is disabled in TS files as
 * recommended by typescript-eslint (it double-reports and misfires on globals
 * like `Buffer`, `fetch`, and `process` that the compiler already knows).
 */
export default [
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "**/*.d.ts"],
  },
  js.configs.recommended,
  {
    files: ["packages/*/src/**/*.ts", "packages/*/test/**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { ecmaVersion: 2022, sourceType: "module" },
    },
    plugins: { "@typescript-eslint": tseslint },
    rules: {
      ...tseslint.configs.recommended.rules,
      // TypeScript resolves identifiers/globals itself; the lint rule is noise.
      "no-undef": "off",
      // Defer unused-var checking to the TS-aware rule.
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // These fire on intentional, working patterns in the SDKs; keep them
      // visible as warnings rather than failing the build.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/ban-ts-comment": "warn",
      "@typescript-eslint/no-empty-object-type": "warn",
      "@typescript-eslint/no-unused-expressions": "warn",
      // Deliberate patterns: async-generator "unsupported op" stubs that only
      // throw (no yield), and a `void x` after an always-throw branch.
      "require-yield": "warn",
      "no-unreachable": "warn",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    // Tests may use console freely.
    files: ["packages/*/test/**/*.ts"],
    rules: {
      "no-console": "off",
    },
  },
  prettier,
];
