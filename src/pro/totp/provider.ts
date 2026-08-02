import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RadonEngine } from "../../engine/radon.js";
import { type Encryptor, getEncryptor } from "../../engine/encryption.js";
import { EncryptionRequiredError, TotpError } from "../../errors.js";
import type { Metadata, RadonUser } from "../../types/entities.js";
import {
  type TotpOptions,
  generateSecret,
  otpauthUri,
  verifyTotp,
} from "./totp.js";

/**
 * 2FA / TOTP add-on layer.
 *
 * Sits on top of ANY primary auth method (email code, password, OAuth, …).
 * A typical flow:
 *   1. `beginEnrollment(userId)` → show the QR (otpauthUri) / secret to the user.
 *   2. `confirmEnrollment(userId, code)` → user proves they scanned it; 2FA is
 *      now enabled and recovery codes are returned (show once).
 *   3. On subsequent logins, after the primary factor succeeds, call
 *      `verify(userId, code)` (or `verifyRecoveryCode`) as the second factor.
 *
 * Secrets and (hashed) recovery codes live in the user's metadata under the
 * reserved `__radon.totp` namespace, and are stripped before a user is returned.
 */

const NS = "__radon";
const RECOVERY_COUNT = 10;

export interface TotpProviderOptions {
  engine: RadonEngine;
  /** Issuer shown in authenticator apps (your app name). */
  issuer: string;
  /** TOTP parameters (digits/period/algorithm). Defaults are Authenticator-standard. */
  totp?: TotpOptions;
  /** Steps of drift tolerated on verify. Default 1 (±30s). */
  window?: number;
  /**
   * Encryptor for the TOTP secret at rest. A TOTP secret is reversible (we must
   * read it back to verify codes), so it MUST be encrypted, not just hashed.
   * Defaults to `getEncryptor()` (reads RADON_ENCRYPTION_KEY). If no key is
   * configured, enrollment throws {@link EncryptionRequiredError}.
   */
  encryptor?: Encryptor;
}

export interface EnrollmentChallenge {
  /** Base32 secret — display for manual entry. */
  secret: string;
  /** otpauth:// URI — render as a QR code for the user to scan. */
  uri: string;
}

export interface EnrollmentResult {
  /** One-time recovery codes. Show these to the user ONCE; only hashes are stored. */
  recoveryCodes: string[];
}

interface TotpState {
  secret?: string;
  enabled?: boolean;
  pending?: string; // secret awaiting confirmation
  recoveryHashes?: string[];
}

export class TotpProvider {
  private readonly encryptor: Encryptor;

  constructor(private readonly opts: TotpProviderOptions) {
    this.encryptor = opts.encryptor ?? getEncryptor();
  }

  /** Whether 2FA is enabled for a user. */
  async isEnabled(userId: string): Promise<boolean> {
    const state = await this.readState(userId);
    return state.enabled === true;
  }

  /**
   * Step 1 — generate a secret and provisioning URI. The secret is stored as
   * `pending` (encrypted at rest) until confirmed; 2FA is not yet active.
   */
  async beginEnrollment(userId: string): Promise<EnrollmentChallenge> {
    // A TOTP secret must be read back to verify codes, so it can't be hashed —
    // it must be encrypted. Refuse to enroll without a configured key.
    if (!this.encryptor.enabled) throw new EncryptionRequiredError("TOTP 2FA");
    const user = await this.getUser(userId);
    const secret = generateSecret();
    await this.writeState(user, { ...(await this.readState(userId)), pending: secret });

    const uri = otpauthUri({
      secret,
      accountName: user.email ?? userId,
      issuer: this.opts.issuer,
      digits: this.opts.totp?.digits,
      period: this.opts.totp?.period,
      algorithm: this.opts.totp?.algorithm,
    });
    return { secret, uri };
  }

  /**
   * Step 2 — confirm the user scanned the secret by verifying a live code.
   * On success 2FA becomes active and fresh recovery codes are returned.
   */
  async confirmEnrollment(userId: string, code: string): Promise<EnrollmentResult> {
    const user = await this.getUser(userId);
    const state = await this.readState(userId);
    if (!state.pending) {
      throw new TotpError("No pending enrollment. Call beginEnrollment first.");
    }
    if (!verifyTotp(state.pending, code, { ...this.opts.totp, window: this.opts.window ?? 1 })) {
      throw new TotpError("Incorrect code. Try again with a fresh code.");
    }

    const { plain, hashes } = generateRecoveryCodes();
    await this.writeState(user, {
      secret: state.pending,
      enabled: true,
      pending: undefined,
      recoveryHashes: hashes,
    });
    return { recoveryCodes: plain };
  }

  /** Second-factor check: verify a TOTP code for an enrolled user. */
  async verify(userId: string, code: string): Promise<boolean> {
    const state = await this.readState(userId);
    if (!state.enabled || !state.secret) {
      throw new TotpError("2FA is not enabled for this user.");
    }
    return verifyTotp(state.secret, code, {
      ...this.opts.totp,
      window: this.opts.window ?? 1,
    });
  }

  /**
   * Verify (and consume) a recovery code. Each code works once; on success it
   * is removed from the stored set.
   */
  async verifyRecoveryCode(userId: string, code: string): Promise<boolean> {
    const user = await this.getUser(userId);
    const state = await this.readState(userId);
    if (!state.enabled || !state.recoveryHashes?.length) return false;

    const hash = hashRecovery(code);
    const idx = state.recoveryHashes.findIndex((h) => constantTimeEqualHex(h, hash));
    if (idx === -1) return false;

    const remaining = state.recoveryHashes.slice();
    remaining.splice(idx, 1);
    await this.writeState(user, { ...state, recoveryHashes: remaining });
    return true;
  }

  /** Disable 2FA and wipe all TOTP state for a user. */
  async disable(userId: string): Promise<void> {
    const user = await this.getUser(userId);
    await this.writeState(user, {});
  }

  /** Regenerate recovery codes (invalidating the old set). Returns the new codes. */
  async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    const user = await this.getUser(userId);
    const state = await this.readState(userId);
    if (!state.enabled) throw new TotpError("2FA is not enabled for this user.");
    const { plain, hashes } = generateRecoveryCodes();
    await this.writeState(user, { ...state, recoveryHashes: hashes });
    return plain;
  }

  // ─── internals ────────────────────────────────────────────────────────
  private async getUser(userId: string): Promise<RadonUser> {
    return this.opts.engine.getUser(userId);
  }

  private async readState(userId: string): Promise<TotpState> {
    const user = await this.opts.engine.adapter.findUserById(userId);
    if (!user) throw new TotpError("User not found.");
    const ns = (user.metadata[NS] as { totp?: TotpState } | undefined) ?? {};
    const stored = ns.totp ?? {};
    // Decrypt the reversible secret fields for in-memory use.
    return {
      ...stored,
      secret: stored.secret ? this.decrypt(stored.secret) : undefined,
      pending: stored.pending ? this.decrypt(stored.pending) : undefined,
    };
  }

  private async writeState(user: RadonUser, totp: TotpState): Promise<void> {
    const prevNs = (user.metadata[NS] as Metadata | undefined) ?? {};
    // Encrypt the reversible secret fields at rest.
    const persisted: TotpState = {
      ...totp,
      secret: totp.secret ? this.encryptor.encrypt(totp.secret) : undefined,
      pending: totp.pending ? this.encryptor.encrypt(totp.pending) : undefined,
    };
    const metadata: Metadata = {
      ...user.metadata,
      [NS]: { ...prevNs, totp: persisted },
    };
    await this.opts.engine.adapter.updateUser(user.id, { metadata });
  }

  /** Decrypt a stored secret, tolerating legacy plaintext if encryption was off. */
  private decrypt(value: string): string {
    if (!this.encryptor.enabled) return value;
    try {
      return this.encryptor.decrypt(value);
    } catch {
      // Value predates encryption (stored plaintext) — return as-is.
      return value;
    }
  }
}

// ─── recovery codes ───────────────────────────────────────────────────────
function generateRecoveryCodes(): { plain: string[]; hashes: string[] } {
  const plain: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < RECOVERY_COUNT; i++) {
    const code = formatRecovery(randomBytes(5));
    plain.push(code);
    hashes.push(hashRecovery(code));
  }
  return { plain, hashes };
}

function formatRecovery(buf: Buffer): string {
  // 10 hex chars grouped "xxxxx-xxxxx".
  const hex = buf.toString("hex");
  return `${hex.slice(0, 5)}-${hex.slice(5, 10)}`;
}

function hashRecovery(code: string): string {
  return createHash("sha256").update(code.replace(/-/g, "").toLowerCase()).digest("hex");
}

function constantTimeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
