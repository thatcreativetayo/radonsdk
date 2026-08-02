# Security

Radon's security model and the results of the hardening pass.

## Threat model in one line

Radon has **no infrastructure that stores user data** — everything lives in the
consumer's database (via an adapter) and the consumer's environment (secrets).
The only always-on Radon service is the license verifier, which never sees user
data. So "encryption at rest" and "secret management" are anchored to the
consumer's own env/DB, never to Radon.

## Secrets are never stored in the clear

| Secret | At rest | Comparison |
| --- | --- | --- |
| Passwords | bcrypt hash | `bcrypt.compare` (constant time) |
| One-time codes | SHA-256 hash | `timingSafeEqual` (engine hasher) |
| Session tokens (opaque) | SHA-256 hash | `timingSafeEqual` |
| JWT session tokens | not stored (stateless); HS256-signed | `timingSafeEqual` on signature |
| Magic-link / reset tokens | SHA-256 hash + HMAC signature | `timingSafeEqual` |
| Refresh tokens | SHA-256 hash | `timingSafeEqualStr` |
| API keys | SHA-256 hash | `timingSafeEqualStr` |
| TOTP secrets | **AES-256-GCM encrypted** (reversible secret) | n/a (decrypted to verify) |
| TOTP recovery codes | SHA-256 hash | `timingSafeEqualHex` |
| Org invite tokens | SHA-256 hash | lookup by hash |

Anything that only needs to be *verified* is hashed (strictly stronger than
encryption). The one value that must be *read back* — the TOTP secret — is
encrypted with AES-256-GCM.

## Encryption at rest (AES-256-GCM)

Set a 32-byte key in the consumer's environment:

```bash
RADON_ENCRYPTION_KEY=$(openssl rand -hex 32)
```

- Used to encrypt reversible secrets (TOTP secrets today; the same `Encryptor`
  is available to adapters/providers for anything else long-lived).
- AES-256-GCM is authenticated — tampering is detected on decrypt.
- Ciphertext is self-describing (`v1.<iv>.<tag>.<ciphertext>`, all base64url).
- If the key is **unset**, features that need reversible encryption (TOTP
  enrollment) throw `EncryptionRequiredError` rather than silently storing a
  plaintext secret. Hash-only secrets (tokens/keys/codes) still work without it.
- The key comes from the consumer's env or `config.encryptionKey` — **never
  hardcoded, never stored by Radon.**

## Timing-safe comparison

Every comparison of a secret/token/code/signature uses Node's
`crypto.timingSafeEqual` (directly or via `timingSafeEqualStr` /
`timingSafeEqualHex` in `engine/encryption.ts`). No `===` on sensitive values.
Length-mismatch branches do a dummy compare to avoid leaking length via timing.

## Cookies (secure by default)

Session cookies set by the framework integrations default to:

- `HttpOnly` — not readable by JS (blocks XSS token theft)
- `Secure` — HTTPS only
- `SameSite=Lax` — blocks cross-site POST cookie attachment (CSRF) while allowing
  top-level navigation (so magic-link/OAuth redirects still land logged-in)
- `Path=/`

All overridable via `cookieOptions`, but safe out of the box. `SameSite=None`
automatically forces `Secure` (browsers reject otherwise).

## CSRF

Radon's own routes are CSRF-resistant by construction: state-changing routes are
JSON POSTs (not triggerable by a cross-site form), the session cookie is
`SameSite=Lax`, and the GET callbacks use unguessable one-time tokens + the OAuth
`state` param.

For a consuming app's OWN cookie-authenticated state-changing endpoints, Radon
ships a double-submit-cookie helper: `issueCsrfToken()` / `verifyCsrfToken()` in
`radon/integrations/*` (re-exported). See `src/integrations/csrf.ts`.

## Impersonation

`auth.sessions.impersonate(adminUserId, targetUserId)` mints a valid session for
another user. **It performs NO authorization check** — Radon has no concept of
who an admin is. The calling app MUST verify the actor's admin privileges
*before* calling. Impersonation tokens carry `imp: true` + `act: <adminId>`
claims and emit an `impersonation` event for audit.

## Input validation

Public functions validate their inputs and throw typed `RadonError`s (stable
`.code`) rather than leaking internal errors. HTTP integrations map error codes
to appropriate status codes (401/403/404/409/429/501).

## Dependency audit

Run `npm run audit` (`npm audit --omit=dev`).

- **Production dependencies: 0 known vulnerabilities.** The sole runtime
  dependency is `bcryptjs`.
- All DB drivers, email SDKs, and `@simplewebauthn/server` are **optional peer
  dependencies** — a consumer only installs the ones they use, and their
  advisories are governed by the consumer's own lockfile.
- Known advisories in the *dev* tree come from `firebase-admin`'s transitive
  `google-gax`/`gaxios` chain (only relevant to consumers using the Firebase
  adapter, who install firebase-admin themselves) and the `vitest`/`vite`/
  `esbuild` test toolchain (never shipped). Neither reaches production installs
  of Radon itself.

## Reporting

Email security@radon.dev (placeholder) with details. Please do not open public
issues for vulnerabilities.
