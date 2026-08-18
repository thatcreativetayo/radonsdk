import type { RadonEngine } from "../engine/radon.js";
import {
  EmailExistsError,
  InvalidCredentialsError,
  PasswordNotSetError,
  WeakPasswordError,
} from "../errors.js";
import type { EmailSender } from "../senders/types.js";
import type { Metadata, RadonUser } from "../types/entities.js";
import { minutesUntil } from "./email-code.js";
import { type PasswordHasher, bcryptHasher } from "./password-hasher.js";
import { type LinkTemplate, defaultResetTemplate } from "./templates.js";

const PROVIDER = "password";
const RESET_PURPOSE = "password-reset";
const RESET_TOKEN_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const RESET_TOKEN_LENGTH = 32;
const RESET_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Reserved metadata namespace where Radon stores the password hash. Kept under
 * a single `__radon` key so it's easy to strip before returning a user, and so
 * it never collides with consumer metadata.
 */
const RADON_NS = "__radon";

export interface EmailPasswordProviderOptions {
  engine: RadonEngine;
  /** Sender used for the password-reset email. */
  sender: EmailSender;
  /** Base URL the reset link points at. The signed token is appended as `token`. */
  resetUrl?: string;
  /** Secret used to sign reset tokens. Supplied by the SDK. */
  signingSecret: string;
  /** Hasher for passwords. Defaults to bcrypt (cost 10). */
  hasher?: PasswordHasher;
  /** Minimum password length. Default 8. */
  minLength?: number;
  resetTemplate?: LinkTemplate;
  appName?: string;
  from?: string;
}

export interface SignupInput {
  email: string;
  password: string;
  /** Metadata applied to a newly-created user. */
  metadata?: Metadata;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface RequestResetInput {
  email: string;
  /** Override the reset base URL for this request (e.g. with a redirect). */
  redirectTo?: string;
}

export interface SetPasswordInput {
  /** The signed token from the reset email's URL. */
  token: string;
  newPassword: string;
}

/**
 * Email + password provider.
 *
 * Signup / login with bcrypt-hashed passwords, plus the full reset flow
 * (request-reset → emailed signed token → set new password). The password hash
 * lives in the user's metadata under a reserved namespace; users returned from
 * this provider are always sanitized so the hash never leaks to callers.
 */
export class EmailPasswordProvider {
  private readonly hasher: PasswordHasher;
  private readonly minLength: number;

  constructor(private readonly opts: EmailPasswordProviderOptions) {
    this.hasher = opts.hasher ?? bcryptHasher();
    this.minLength = opts.minLength ?? 8;
  }

  /** Create an account with an email + password. */
  async signup(input: SignupInput): Promise<{ user: RadonUser }> {
    const email = normalize(input.email);
    this.assertStrong(input.password);
    const { engine } = this.opts;

    const existing = await engine.adapter.findUserByEmail(email);
    if (existing && getPasswordHash(existing)) {
      throw new EmailExistsError();
    }

    const passwordHash = await this.hasher.hash(input.password);

    // resolveUser handles create-or-merge; then we attach the password hash.
    const { user } = await engine.resolveUser({
      email,
      emailVerified: false,
      provider: PROVIDER,
      providerAccountId: email,
      userMetadata: input.metadata,
    });
    const updated = await engine.adapter.updateUser(user.id, {
      metadata: withPasswordHash(user.metadata, passwordHash, input.metadata),
    });
    return { user: sanitize(updated) };
  }

  /** Authenticate an email + password. */
  async login(input: LoginInput): Promise<{ user: RadonUser }> {
    const email = normalize(input.email);
    const { engine } = this.opts;

    const user = await engine.adapter.findUserByEmail(email);
    // Uniform error whether the user is missing or the password is wrong, to
    // avoid leaking which emails have accounts.
    if (!user) throw new InvalidCredentialsError();
    const hash = getPasswordHash(user);
    if (!hash) throw new InvalidCredentialsError();

    const ok = await this.hasher.verify(input.password, hash);
    if (!ok) throw new InvalidCredentialsError();

    return { user: sanitize(user) };
  }

  /**
   * Begin a password reset: issue a signed token and email it. Always resolves
   * without error even if the email has no account, so callers can't use it to
   * enumerate users. (No email is sent for unknown addresses.)
   */
  async requestReset(input: RequestResetInput): Promise<{ sent: boolean }> {
    const email = normalize(input.email);
    const { engine, sender } = this.opts;

    const user = await engine.adapter.findUserByEmail(email);
    if (!user) return { sent: false };

    const { code: token, expiresAt } = await engine.issueCode({
      identifier: email,
      purpose: RESET_PURPOSE,
      overrides: {
        length: RESET_TOKEN_LENGTH,
        alphabet: RESET_TOKEN_ALPHABET,
        ttlMs: RESET_TTL_MS,
      },
    });

    const { encodeSignedToken } = await import("./magic-link.js");
    const signed = encodeSignedToken(email, token, this.opts.signingSecret);
    const base = input.redirectTo ?? this.opts.resetUrl;
    if (!base) {
      throw new Error(
        "resetUrl is required to send a password-reset link. Configure emailPassword.resetUrl.",
      );
    }
    const url = `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(signed)}`;

    const template = this.opts.resetTemplate ?? defaultResetTemplate;
    const { subject, html, text } = template({
      url,
      expiresInMinutes: minutesUntil(expiresAt, engine),
      appName: this.opts.appName,
    });
    await sender.send({ to: email, subject, html, text, from: this.opts.from });
    return { sent: true };
  }

  /** Complete a reset: verify the signed token and set a new password. */
  async setPassword(input: SetPasswordInput): Promise<{ user: RadonUser }> {
    this.assertStrong(input.newPassword);
    const { engine } = this.opts;

    const { decodeSignedToken } = await import("./magic-link.js");
    const { email, token } = decodeSignedToken(input.token, this.opts.signingSecret);

    await engine.verifyCode({ identifier: email, code: token, purpose: RESET_PURPOSE });

    const user = await engine.adapter.findUserByEmail(email);
    if (!user) throw new InvalidCredentialsError();

    const passwordHash = await this.hasher.hash(input.newPassword);
    const updated = await engine.adapter.updateUser(user.id, {
      metadata: withPasswordHash(user.metadata, passwordHash),
    });

    // New password → revoke existing (engine) sessions for safety.
    await engine.revokeUserSessions(user.id);

    return { user: sanitize(updated) };
  }

  private assertStrong(password: string): void {
    if (typeof password !== "string" || password.length < this.minLength) {
      throw new WeakPasswordError(
        `Password must be at least ${this.minLength} characters.`,
      );
    }
  }
}

// ─── Metadata helpers ───────────────────────────────────────────────────────
interface RadonMeta {
  passwordHash?: string;
}

function getPasswordHash(user: RadonUser): string | undefined {
  const ns = user.metadata[RADON_NS] as RadonMeta | undefined;
  return ns?.passwordHash;
}

function withPasswordHash(
  existing: Metadata,
  passwordHash: string,
  extra?: Metadata,
): Metadata {
  const prevNs = (existing[RADON_NS] as RadonMeta | undefined) ?? {};
  return {
    ...existing,
    ...(extra ?? {}),
    [RADON_NS]: { ...prevNs, passwordHash },
  };
}

/** Strip the reserved namespace so a returned user never carries the hash. */
export function sanitize(user: RadonUser): RadonUser {
  if (!(RADON_NS in user.metadata)) return user;
  const { [RADON_NS]: _omit, ...rest } = user.metadata;
  return { ...user, metadata: rest };
}

function normalize(email: string): string {
  return email.trim().toLowerCase();
}
