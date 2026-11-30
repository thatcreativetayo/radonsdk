# Contributing to Radon

Thanks for your interest in contributing! Radon is a suite of provider-agnostic SDKs, and contributions — bug fixes, new providers, docs, tests — are very welcome.

## Getting started

Radon is a [pnpm](https://pnpm.io) workspace. You'll need **Node ≥ 18** and **pnpm 11+**.

```bash
git clone https://github.com/thatcreativetayo/radonsdk.git
cd radonsdk
pnpm install
```

Then, from the repo root:

```bash
pnpm build        # build all packages (tsup: ESM + CJS + d.ts)
pnpm typecheck    # tsc --noEmit across every package
pnpm test         # run every package's test suite (vitest)
pnpm lint         # eslint over packages/*/src
pnpm format       # prettier --write
```

To work on a single package, use pnpm's filter:

```bash
pnpm --filter @radonsdk/payments test
pnpm --filter @radonsdk/payments build
```

## Project layout

Each SDK lives under `packages/<name>` and keeps its own `src/`, `test/`, `README.md`, and `package.json`. Most SDKs share the same internal shape:

- `src/core/` — the facade, config, HTTP client, and shared primitives
- `src/providers/` — one file per provider adapter, lazy-loaded via a registry
- `src/pro/` — the license client and Pro-only features
- `test/` — vitest suites, including a mock-fetch harness for wire-format tests

Shared tooling is at the root: `tsconfig.base.json` (each package extends it), `eslint.config.mjs`, and `.prettierrc.json`.

## Coding conventions

- **TypeScript, strict.** The shared config enables `strict`, `noUncheckedIndexedAccess`, and more. Keep it green — `pnpm typecheck` must pass.
- **Formatting is automated.** Run `pnpm format` before committing; CI runs `pnpm format:check`.
- **No secrets, ever.** Never commit real API keys, tokens, or `.env` files. Adapters read credentials from `RADON_<PROVIDER>_*` environment variables — the library never stores or manages credentials. Tests use obvious dummy values.
- **No silent failures.** Unsupported operations throw typed errors; they never return a fake success.

## Adding a provider

Each SDK exposes a provider contract (e.g. `PaymentProvider`, `StorageProvider`) and a `BaseProvider` to extend. In broad strokes:

1. Add `src/providers/<slug>.ts` implementing the contract.
2. Register it in `src/builtins.ts` with a lazy dynamic import.
3. Add the subpath to `package.json` `exports` and `tsup.config.ts` entries.
4. Add a `test/providers/<slug>.test.ts` wire-format test using the mock-fetch harness.
5. Document its credentials in `.env.example` (variable names only).

New third-party providers are Pro-gated by default (see each SDK's `src/core/tiers.ts`).

## Commits & pull requests

- Use clear, conventional commit messages (`feat:`, `fix:`, `docs:`, `chore:`, `test:`).
- Before opening a PR, make sure `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` all pass — the CI workflow runs the full checks on Node 22 and the AI package test suite on Node 18 and 20.
- Keep PRs focused. One provider, one fix, or one feature per PR is easiest to review.

## Reporting issues

Open an issue at [github.com/thatcreativetayo/radonsdk/issues](https://github.com/thatcreativetayo/radonsdk/issues). For security-sensitive reports, please **do not** open a public issue — see the security policy in `packages/auth/SECURITY.md`.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
