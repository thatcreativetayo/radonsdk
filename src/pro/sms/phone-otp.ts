import type { RadonEngine } from "../../engine/radon.js";
import type { RadonUser } from "../../types/entities.js";
import type { SmsSender } from "./types.js";

const PURPOSE = "phone-otp";
const PROVIDER = "phone";
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes — SMS codes are typically short-lived

export interface PhoneOtpProviderOptions {
  engine: RadonEngine;
  sender: SmsSender;
  /** Message template. Receives the code and expiry; returns the SMS body. */
  template?: (data: { code: string; expiresInMinutes: number; appName?: string }) => string;
  /** Shown in the default SMS copy. */
  appName?: string;
  /** From number / Messaging Service SID override. */
  from?: string;
  /** Code lifetime in ms. Default 5 minutes. */
  ttlMs?: number;
}

export interface SendPhoneCodeInput {
  phone: string;
  metadata?: Record<string, unknown>;
}

export interface VerifyPhoneCodeInput {
  phone: string;
  code: string;
}

export interface PhoneOtpVerifyResult {
  user: RadonUser;
  created: boolean;
}

/**
 * Phone / SMS one-time-code provider.
 *
 * The SMS analogue of {@link EmailCodeProvider}: `sendCode` issues a numeric
 * code through the engine and texts it; `verify` checks the code and resolves
 * the caller to a Radon user keyed by phone number. All the security machinery
 * (rate limiting, single-use, expiry, attempt-locking) comes from the engine.
 *
 * Merge note: phone accounts have no verified email, so they resolve/link by
 * (provider="phone", providerAccountId=phone) and do NOT merge-by-email.
 */
export class PhoneOtpProvider {
  constructor(private readonly opts: PhoneOtpProviderOptions) {}

  /** Issue a code for `phone` and deliver it via SMS. */
  async sendCode(input: SendPhoneCodeInput): Promise<{ expiresAt: Date }> {
    const phone = normalizePhone(input.phone);
    const { engine, sender } = this.opts;
    const ttlMs = this.opts.ttlMs ?? DEFAULT_TTL_MS;

    const { code, expiresAt } = await engine.issueCode({
      identifier: phone,
      purpose: PURPOSE,
      metadata: input.metadata,
      overrides: { ttlMs },
    });

    const nowMs = engine.config.now().getTime();
    const expiresInMinutes = Math.max(1, Math.round((expiresAt.getTime() - nowMs) / 60000));
    const body = (this.opts.template ?? defaultSmsTemplate)({
      code,
      expiresInMinutes,
      appName: this.opts.appName,
    });

    await sender.send({ to: phone, text: body, from: this.opts.from });
    return { expiresAt };
  }

  /** Verify a submitted code and resolve/create the user (by phone). */
  async verify(input: VerifyPhoneCodeInput): Promise<PhoneOtpVerifyResult> {
    const phone = normalizePhone(input.phone);
    const { engine } = this.opts;

    await engine.verifyCode({ identifier: phone, code: input.code, purpose: PURPOSE });

    const { user, created } = await engine.resolveUser({
      // No email → resolve/link purely by the phone identity.
      provider: PROVIDER,
      providerAccountId: phone,
      userMetadata: { phone },
      identityMetadata: { phone },
    });
    return { user, created };
  }
}

/** Normalize a phone number: strip spaces/dashes/parens, keep a leading +. */
export function normalizePhone(phone: string): string {
  const trimmed = phone.trim();
  const plus = trimmed.startsWith("+") ? "+" : "";
  return plus + trimmed.replace(/[^\d]/g, "");
}

function defaultSmsTemplate(data: {
  code: string;
  expiresInMinutes: number;
  appName?: string;
}): string {
  const who = data.appName ? `${data.appName}: ` : "";
  return `${who}Your verification code is ${data.code}. It expires in ${data.expiresInMinutes} minutes.`;
}
