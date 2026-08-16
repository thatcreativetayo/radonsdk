# Deferred providers

Radon Payments targets **24 of 32 providers for full implementation** with real
API calls and signature-verified webhooks. The 8 below are **not stubbed** — they
are not registered, not exported, and calling them is impossible (they simply
aren't in the registry). This document is the explicit, honest record of what
remains, per the project's "no silent `throw new Error('not implemented')`" rule.

(Roster: 30 original providers + OPay + Bachs = 32. Free tier: stripe, paystack,
paypal, opay, bachs. Everything else is Pro-gated — see `src/core/tiers.ts`.
Gating is a licensing concern only; Pro adapters are built to the same bar.)

Two reasons a provider is here: **(A)** its request signing requires an
asymmetric-crypto scheme that can't be implemented reliably without the exact key
material and certificate handling, or **(B)** its product is payout/transfer
first and does not map onto a customer-facing `charge()` without misrepresenting
what the API does.

Each spec below is enough to implement the adapter against the real API following
the existing `BaseProvider` pattern (see `src/providers/stripe.ts`).

---

## Worldpay (reason B-ish: action-link driven, multiple product APIs)

**Why deferred:** Worldpay Access is driven by HATEOAS `_links`/`_actions`
returned on each response (settle/refund/cancel are discovered links, not fixed
paths), and there are several overlapping product APIs (Access Payments, older
XML redirect). Mapping the link-driven model onto Radon's `id`-string interface
correctly needs the real response link shapes, which must be confirmed against a
live sandbox rather than guessed.

**To implement:**
- Base: `https://try.access.worldpay.com` (test) / `https://access.worldpay.com` (live).
- Auth: `Authorization: Basic base64(username:password)`.
- Media type: `Content-Type`/`Accept: application/vnd.worldpay.payments-v7+json`.
- Charge: `POST /api/payments` with
  `{ transactionReference, merchant: { entity }, instruction: { narrative: { line1 }, value: { currency, amount /* minor units */ }, paymentInstrument: { type: "card/token" | "card/plain", ... } } }`.
- Outcome is in `outcome` (`authorized`/`refused`); persist the `self`/`events`
  link. Settlement, refund, and cancel are `POST`s to the URLs under `_links`
  (e.g. `payments:refund`) — the adapter must store and follow these, so
  `ChargeResult.raw` should retain `_links` and `refund()` should accept the
  payment's events link as `chargeId`.
- Webhook: Worldpay signs event notifications with an HMAC; confirm the header
  and signed-string construction against the dashboard's webhook config.

## Wise (reason B: payout/transfer platform)

**Why deferred:** Wise's API creates quotes → recipient accounts → transfers
funded from *your* balance. There is no "accept a card payment from a customer"
primitive, so `charge()` cannot be honestly implemented; forcing it would
misrepresent the API. A Wise adapter belongs behind a future `Payout` interface.

**To implement (as payouts, future interface):**
- Base: `https://api.sandbox.transferwise.tech` / `https://api.wise.com`.
- Auth: `Authorization: Bearer <api token>`; `profileId` scopes resources.
- Flow: `POST /v3/profiles/{id}/quotes` → `POST /v1/accounts` (recipient) →
  `POST /v1/transfers` → `POST /v3/profiles/{id}/transfers/{id}/payments`
  (fund). Amounts are decimal major units.
- Webhooks: subscribe via `/v3/profiles/{id}/subscriptions`; verify with the
  Wise public-key signature (`X-Signature-SHA256`, RSA-SHA256 over the body).

## Payoneer (reason B: payout + OAuth)

**Why deferred:** Payoneer is a mass-payout / payee-management platform behind
OAuth2 authorization-code onboarding. Like Wise, it has no customer `charge`
primitive and belongs behind a `Payout` interface.

**To implement (as payouts, future interface):**
- OAuth2 (`/v4/oauth2/token`) with `programId`, client id/secret.
- Payouts via `POST /v4/programs/{programId}/payouts`; payee status via the
  payees endpoints. Confirm sandbox host from the Payoneer developer portal.

## Alipay (reason A: RSA2 request/response signing)

**Why deferred:** Every Alipay Global/OpenAPI request must be signed RSA2
(`SHA256withRSA`) with the merchant private key, and every response verified with
Alipay's public key, over a canonicalized parameter string. This needs the exact
key PEMs and canonicalization, verified end-to-end against a sandbox.

**To implement:**
- Global base: `https://open-sea-global.alipay.com/ams/api` (Antom) or the legacy
  gateway `https://openapi.alipay.com/gateway.do`.
- Sign: build the sorted `key=value&…` string, `SHA256withRSA` with
  `RADON_ALIPAY_PRIVATE_KEY`, base64 → `sign` param; set `sign_type=RSA2`.
- Charge: `alipay.trade.page.pay` (redirect) or `alipay.trade.precreate` (QR) →
  return `requires_action` + the redirect/QR. Amounts are decimal major units.
- Refund: `alipay.trade.refund`.
- Webhook: verify the async notification by `SHA256withRSA`-checking the sorted
  params (minus `sign`/`sign_type`) against `RADON_ALIPAY_ALIPAY_PUBLIC_KEY`.
- Use Node `crypto.createSign('RSA-SHA256')` / `createVerify` — no new deps.

## WeChat Pay (reason A: API v3 RSA signing + cert rotation)

**Why deferred:** WeChat Pay API v3 signs requests with `SHA256withRSA` over a
constructed string (method, URL path, timestamp, nonce, body), returns bodies
encrypted with the platform certificate (AES-256-GCM), and requires platform
certificate download + rotation. Correct implementation needs the merchant
private key, serial number, and live platform certs.

**To implement:**
- Base: `https://api.mch.weixin.qq.com`.
- Auth header: `Authorization: WECHATPAY2-SHA256-RSA2048 mchid="…",nonce_str="…",timestamp="…",serial_no="…",signature="…"`
  where signature = `SHA256withRSA(RADON_WECHATPAY_PRIVATE_KEY, "METHOD\nURL\ntimestamp\nnonce\nbody\n")`.
- Charge: Native (`/v3/pay/transactions/native` → QR `code_url`) or H5/JSAPI.
  Amounts are integer minor units (fen) — matches `Money`.
- Refund: `/v3/refund/domestic/refunds`.
- Webhook: decrypt `resource` (AES-256-GCM with `RADON_WECHATPAY_API_V3_KEY`),
  verify `Wechatpay-Signature` with the downloaded platform certificate.
- All doable with Node `crypto`; the blocker is cert lifecycle + verified vectors.

## Cellulant / Tingg (reason A: AES payload encryption)

**Why deferred:** Cellulant's Tingg checkout encrypts the request payload with
AES (a merchant `IV key` + access/secret), and the exact cipher mode, key
derivation, and IV handling must be confirmed against the live sandbox to avoid
shipping a broken cipher.

**To implement:**
- OAuth2 client-credentials for a bearer token (`RADON_CELLULANT_CLIENT_ID` /
  `RADON_CELLULANT_CLIENT_SECRET`), then Tingg checkout with an AES-encrypted
  `payload` field built from `RADON_CELLULANT_IV_KEY` + `serviceCode`.
- Charge: create a checkout request → return `requires_action` + the hosted
  checkout redirect. Amounts are decimal major units (NGN/KES/GHS/…).
- Webhook: verify the acknowledgement signature/checksum documented for your
  service code, then map `statusCode` to the normalized event.
- Node `crypto` `createCipheriv('aes-256-cbc', …)` covers it once the exact
  mode/IV construction is confirmed.

## BitPay (reason A: secp256k1 ECDSA request signing)

**Why deferred:** BitPay's Cryptographically Secure API signs every request with
a secp256k1 **ECDSA** signature. The client generates a private key, derives a
SIN (a base58check-encoded identity from the public key), pairs it with the
merchant to obtain a token, then signs each call. Getting the signed-message
construction, DER encoding, and SIN derivation exactly right requires validation
against a live pairing — guessing risks a signer that BitPay silently rejects.

**To implement:**
- Base: `https://test.bitpay.com` (test) / `https://bitpay.com` (live).
- Key/identity: generate a secp256k1 keypair (Node `crypto.createECDH('secp256k1')`
  or `generateKeyPairSync('ec', { namedCurve: 'secp256k1' })`). Compute the SIN
  (BitPay's identity) from the compressed public key via the documented
  double-SHA256 + RIPEMD160 + base58check scheme. Pair once to get a token.
- Per-request signing headers:
  - `X-Identity`: the compressed public key, hex.
  - `X-Signature`: DER-encoded ECDSA signature (hex) over the string
    `<full URL><JSON body>` — e.g. sign `"https://bitpay.com/invoices{\"price\":...}"`.
- Charge: `POST /invoices` with
  `{ price, currency, orderId, notificationURL, redirectURL, token }` →
  response `{ data: { id, url, status, price, currency } }`. `url` is the hosted
  invoice; return `requires_action` + that redirect. `price` is decimal major
  units; the crypto amount is chosen by the payer on the invoice page (surface
  it from `paymentCodes`/`paymentSubtotals` in `raw`).
- Retrieve: `GET /invoices/{id}?token=…`; statuses `new`/`paid`/`confirmed`/
  `complete`/`expired`/`invalid` → map to `requires_action`/`pending`/`succeeded`/
  `cancelled`.
- Webhook (IPN): BitPay IPNs are **not** HMAC-signed. Verify by re-fetching the
  invoice by id (`GET /invoices/{id}`) and trusting only the fetched `status` —
  never the POST body. `parseWebhook` should therefore be treated as "parse +
  re-fetch to confirm", which needs the token, so document that clearly.
- All primitives exist in Node `crypto` (secp256k1 ECDSA); the blocker is
  verifying SIN derivation + the exact signed-string against a real pairing.

## Circle (reason A/B: Bearer charge is easy, SNS webhook verification is not)

**Why deferred:** Circle's payment/paymentIntent creation is a straightforward
Bearer-auth REST call, but its notifications are delivered through **AWS SNS**:
the endpoint must handle `SubscriptionConfirmation` (visit `SubscribeURL`) and
verify each `Notification` by fetching the `SigningCertURL` certificate and
RSA-verifying a canonical string built from specific message fields in a fixed
order. Shipping SNS verification unverified risks accepting forged notifications
— a security defect. Deferred until the canonicalization can be validated.

**To implement:**
- Base: `https://api-sandbox.circle.com` (test) / `https://api.circle.com` (live).
- Auth: `Authorization: Bearer <api key>`.
- Charge (on-chain USDC via payment intents):
  `POST /v1/paymentIntents` with
  `{ idempotencyKey, amount: { amount /* "10.00" */, currency: "USD" }, settlementCurrency: "USD", paymentMethods: [{ type: "blockchain", chain: "ETH" }] }`
  → response `data.id`, `data.paymentMethods[].address` (the deposit address,
  populated once created), `data.status`. Return `requires_action` and put the
  chain address + amount in the `crypto` block (asset `USDC`, `fiatEquivalent`
  the requested fiat). Amounts are decimal major units.
- Retrieve: `GET /v1/paymentIntents/{id}`; map `status`
  (`created`/`pending`/`complete`/`expired`) to Radon statuses.
- Refund: on-chain USDC settlement — no card-style refund; declare unsupported
  (like the other crypto adapters).
- Webhook (AWS SNS): implement `SubscriptionConfirmation` handling and
  `Notification` verification — fetch `SigningCertURL` (validate it is an
  `*.amazonaws.com` host), build the canonical string from
  `Message,MessageId,Subject?,Timestamp,TopicArn,Type` (or the Subscription
  fields), and `crypto.createVerify('RSA-SHA1'|'RSA-SHA256')`. Circle also
  exposes an ECDSA public key at `/v2/notifications/publicKey/{id}` in the newer
  model — confirm which applies to the account before implementing.

---

## Implemented-but-scoped capabilities (not deferred providers)

**Bachs — usage-based / metered billing (not modeled).** The Bachs adapter
(`src/providers/bachs.ts`) is fully implemented (charge, refund, subscription-
via-checkout, HMAC-SHA256 webhooks). Its brief mentioned *usage-based* billing
(meter by API calls/tokens/seats), but Bachs's public API (`docs.bachs.io`,
`llms.txt`) exposes **no meter/usage-record endpoint** — products, subscriptions,
and payments only. There is nothing to call, so the core `ChargeInput` /
`SubscriptionInput` types are intentionally left unextended rather than adding a
metering shape that maps to no API. Revisit if/when Bachs ships a metering API.

**Bachs — failed-payment retry.** Handled server-side by Bachs (retry-with-
backoff) and observable via the `collection.failed` / `invoice.payment_failed`
webhook events, which normalize into `payment.failed` and fire the existing
`onPaymentFailed` hook. No bespoke recovery hook was added — the existing hook
surface already covers it.

**A few Bachs wire details are marked `// VERIFY vs sandbox`** in the adapter
(exact webhook signature header name, the ad-hoc-price field on the checkout-
session body). The docs host was unreachable from the build environment; the
signing *algorithm* (HMAC-SHA256 over `{timestamp}.{body}`, 300s window),
base URLs, decimal-string money, and Bearer auth are confirmed. Validate the
flagged names against the live sandbox before publishing.


