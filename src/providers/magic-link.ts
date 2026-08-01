import { createHmac, timingSafeEqual } from "node:crypto";
import type { RadonEngine } from "../engine/radon.js";
import { TokenInvalidError } from "../errors.js";
import type { EmailSender } from "../senders/types.js";
import type { RadonUser } from "../types/entities.js";
import { minutesUntil } from "./email-code.js";
import { type LinkTemplate, defaultLinkTemplate } from "./templates.js";

const PURPOSE = "magic-link";
const PROVIDER = "email";
// Long, unambiguous token — same engine mechanism as codes, different shape.
const TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const TOKEN_LENGTH = 32;
const DEFAULT_TTL_MS = 15 * 60 * 1000; // 15 minutes

export interface MagicLinkProviderOptions {
  engine: RadonEngine;
  sender: EmailSender;
  /**
   * URL the link points at, e.g. "https://app.com/auth/verify". The signed
   * token is appended as a `token` query parameter.
   */
  baseUrl: string;
  /**
   * Secret used to sign the link token, binding it to the email so the URL is
   * tamper-evident. Defaults to the engine's configured session/hasher secret
   * material via `signingSecret`; must be provided by the SDK.
   */
  signingSecret: string;
  /** Link lifetime in ms. Default 15 minutes. */
  ttlMs?: number;
  template?: LinkTemplate;
  appName?: string;
  from?: string;
}

export interface SendLinkInput {
  email: string;
  /**
   * Optional override of the base URL for this send (e.g. to carry a
   * post-login redirect path). The token is still appended as `token`.
   */
  redirectTo?: string;
  metadata?: Record<string, unknown>;
}

export interface MagicLinkVerifyResult {
  user: RadonUser;
  created: boolean;
}

/**
 * Magic-link provider.
 *
 * Shares the engine's one-time-code mechanism with {@link EmailCodeProvider} —
 * it issues a long random token (instead of a 6-digit code), then wraps it in a
 * signed, URL-safe string bound to the recipient's email. The signature makes
 * the link self-verifying before we even hit the database, and the underlying
 * engine record still enforces expiry and single use.
 */
export class MagicLinkProvider {
  constructor(private readonly opts: MagicLinkProviderOptions) {}

  /** Issue a magic link for `email` and deliver it. */
  async sendLink(input: SendLinkInput): Promise<{ expiresAt: Date; url: string }> {
    const email = normalize(input.email);
    const { engine, sender } = this.opts;
    const ttlMs = this.opts.ttlMs ?? DEFAULT_TTL_MS;

    const { code: token, expiresAt } = await engine.issueCode({
      identifier: email,
      purpose: PURPOSE,
      metadata: input.metadata,
      overrides: { length: TOKEN_LENGTH, alphabet: TOKEN_ALPHABET, ttlMs },
    });

    const signed = encodeSignedToken(email, token, this.opts.signingSecret);
    const url = buildUrl(input.redirectTo ?? this.opts.baseUrl, signed);

    const expiresInMinutes = minutesUntil(expiresAt, engine);
    const template = this.opts.template ?? defaultLinkTemplate;
    const { subject, html, text } = template({
      url,
      expiresInMinutes,
      appName: this.opts.appName,
    });

    await sender.send({ to: email, subject, html, text, from: this.opts.from });
    return { expiresAt, url };
  }

  /**
   * Verify a signed link token (the `token` query param). Checks the signature,
   * then the underlying engine record, then resolves/creates the user.
   */
  async verify(signedToken: string): Promise<MagicLinkVerifyResult> {
    const { engine } = this.opts;
    const { email, token } = decodeSignedToken(signedToken, this.opts.signingSecret);

    await engine.verifyCode({ identifier: email, code: token, purpose: PURPOSE });

    const { user, created } = await engine.resolveUser({
      email,
      emailVerified: true,
      provider: PROVIDER,
      providerAccountId: email,
    });
    return { user, created };
  }
}

// ─── Signed token codec ─────────────────────────────────────────────────────
// Format: base64url(email) "." token "." base64url(hmac_sha256(secret, email "." token))

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function encodeSignedToken(
  email: string,
  token: string,
  secret: string,
): string {
  const emailPart = Buffer.from(email, "utf8").toString("base64url");
  const payload = `${emailPart}.${token}`;
  const sig = sign(payload, secret);
  return `${payload}.${sig}`;
}

export function decodeSignedToken(
  signedToken: string,
  secret: string,
): { email: string; token: string } {
  const parts = signedToken.split(".");
  if (parts.length !== 3) throw new TokenInvalidError("Malformed magic-link token.");
  const [emailPart, token, sig] = parts as [string, string, string];

  const expected = sign(`${emailPart}.${token}`, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new TokenInvalidError("Bad magic-link signature.");
  }

  let email: string;
  try {
    email = Buffer.from(emailPart, "base64url").toString("utf8");
  } catch {
    throw new TokenInvalidError("Unreadable magic-link token.");
  }
  return { email, token };
}

function buildUrl(base: string, signedToken: string): string {
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}token=${encodeURIComponent(signedToken)}`;
}

function normalize(email: string): string {
  return email.trim().toLowerCase();
}
