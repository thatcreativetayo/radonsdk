<div align="center">

# Radon

### Stop gluing vendor SDKs together.

**One provider-agnostic API for auth, payments, storage, email & AI** — 126+ providers, swappable by config, self-hosted, no lock-in.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](./CONTRIBUTING.md)
[![Built with TypeScript](https://img.shields.io/badge/built%20with-TypeScript-3178c6.svg)](https://www.typescriptlang.org/)

[Documentation](https://radonsdk.xyz/docs) · [Website](https://radonsdk.xyz) · [Pricing](https://radonsdk.xyz/pricing)

</div>

---

## What is Radon?

Every backend ends up gluing together a pile of vendor SDKs — one for payments, another for email, another for storage — each with its own API shape, auth scheme, and webhook format. Swap a provider and you rewrite your integration.

Radon is a suite of **provider-agnostic SDKs**. You write `payments.charge()`, `email.send()`, `storage.upload()`, or `ai.chat()` **once**, and switch the underlying provider with a config change — never a code change. Provider-specific quirks are absorbed inside each adapter and never leak into your code.

- **You own your data.** No hosted Radon service sits between you and your providers or your database.
- **Free is complete, not crippled.** The core of every SDK is MIT-licensed and fully functional.
- **No lock-in.** Every SDK ships a bring-your-own-provider interface and a raw-client escape hatch.

## The SDKs

| Package | What it does | Providers |
| --- | --- | --- |
| [`@radonsdk/auth`](./packages/auth) | Authentication you actually own — email codes, magic links, passwords, JWT sessions, and OAuth, over any database and framework. | 50 OAuth |
| [`@radonsdk/payments`](./packages/payments) | One typed `charge()` across payment providers — global, African, and crypto. | 24 |
| [`@radonsdk/storage`](./packages/storage) | One `upload()` across file-storage providers — object storage, CDN/media, self-hosted, and local. | 26 |
| [`@radonsdk/email`](./packages/email) | One `send()` across email providers — Western, African, and raw cloud. | 16 |
| [`@radonsdk/ai`](./packages/ai) | One `chat()` across LLM providers, with normalized streaming and unified tool-calling. | 10 |

## Install

Each SDK is published independently — install only what you need:

```bash
npm install @radonsdk/auth
npm install @radonsdk/payments
npm install @radonsdk/storage
npm install @radonsdk/email
npm install @radonsdk/ai
```

Every package is ESM + CJS, strict TypeScript, Node ≥ 18, with zero (or minimal, optional) runtime dependencies.

## Quickstart

The shape is the same across all five — configure a provider, call the unified method, swap providers via config:

```ts
import { RadonPayments, money } from "@radonsdk/payments";

const payments = new RadonPayments({
  providers: { stripe: {} },        // credentials come from RADON_STRIPE_SECRET_KEY
  defaultProvider: "stripe",
});

await payments.charge({
  amount: money(1999, "USD"),       // always integer minor units + ISO-4217 currency
  customer: { email: "ada@example.com" },
});
```

See each package's README for its full quickstart and API surface. Full guides and the API reference live at **[radonsdk.xyz/docs](https://radonsdk.xyz/docs)**.

## Free vs. Pro

Radon is **free and MIT-licensed**. Every SDK's core is fully functional on the free tier — the free/pro split is about breadth (how many providers and advanced features), never about crippling the core.

| | Free | Pro |
| --- | --- | --- |
| **auth** | Email codes, magic links, passwords, Google OAuth, JWT, free framework integrations | 50 OAuth providers, TOTP/2FA, WebAuthn, SMS OTP, orgs, API keys, more |
| **payments** | `stripe`, `paystack`, `paypal`, `opay`, `bachs` | All other providers + bring-your-own |
| **storage** | `s3`, `r2`, `local` | All other providers + resumable uploads + multi-provider failover |
| **email** | `resend`, `sendgrid`, `smtp` | All other providers + batch + templates + delivery webhooks |
| **ai** | `openai`, `anthropic`, `groq` | All other providers + embeddings, vision, structured output, fallback chains |

Pro is a **one-time purchase — one key, every SDK, for life** (not a subscription, not domain-locked). Pro features ship in the source and are gated at runtime by a license key verified once at startup and cached. Get a key at **[radonsdk.xyz/pricing](https://radonsdk.xyz/pricing)**.

## Repository layout

```
radon/
├── packages/
│   ├── auth/          @radonsdk/auth
│   ├── payments/      @radonsdk/payments
│   ├── storage/       @radonsdk/storage
│   ├── email/         @radonsdk/email
│   └── ai/            @radonsdk/ai
├── .github/workflows/ CI: lint, typecheck, test, build
├── tsconfig.base.json shared TypeScript config
└── pnpm-workspace.yaml
```

This is a [pnpm](https://pnpm.io) workspace. To work on it locally:

```bash
pnpm install
pnpm build        # build all packages (tsup)
pnpm typecheck    # tsc --noEmit across all packages
pnpm test         # run every package's test suite
pnpm lint         # eslint
```

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, conventions, and how to add a provider.

## License

[MIT](./LICENSE) © Radon SDK. The SDKs are MIT-licensed; the Pro tier is unlocked by a commercial license key verified at runtime.
