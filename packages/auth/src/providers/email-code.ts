import type { RadonEngine } from "../engine/radon.js";
import type { EmailSender } from "../senders/types.js";
import type { RadonUser } from "../types/entities.js";
import { type CodeTemplate, defaultCodeTemplate } from "./templates.js";

const PURPOSE = "email-code";
const PROVIDER = "email";

export interface EmailCodeProviderOptions {
  engine: RadonEngine;
  sender: EmailSender;
  /** Overrides the code email template. */
  template?: CodeTemplate;
  /** Shown in default email copy. */
  appName?: string;
  /** From override for this provider's mail (else the sender default is used). */
  from?: string;
}

export interface SendCodeInput {
  email: string;
  /** Optional metadata carried on the code, returned to you on verify. */
  metadata?: Record<string, unknown>;
}

export interface VerifyCodeInput {
  email: string;
  code: string;
}

export interface EmailCodeVerifyResult {
  user: RadonUser;
  created: boolean;
}

/**
 * Email one-time-code provider.
 *
 * Thin wrapper over the engine: `sendCode` issues a code and emails it;
 * `verify` checks the code and resolves the caller to a Radon user (creating or
 * merging by verified email). Rate limiting, single-use, expiry, and
 * attempt-locking all come from the engine.
 */
export class EmailCodeProvider {
  constructor(private readonly opts: EmailCodeProviderOptions) {}

  /** Issue a code for `email` and deliver it. */
  async sendCode(input: SendCodeInput): Promise<{ expiresAt: Date }> {
    const email = normalize(input.email);
    const { engine, sender } = this.opts;

    const { code, expiresAt } = await engine.issueCode({
      identifier: email,
      purpose: PURPOSE,
      metadata: input.metadata,
    });

    const expiresInMinutes = minutesUntil(expiresAt, engine);
    const template = this.opts.template ?? defaultCodeTemplate;
    const { subject, html, text } = template({
      code,
      expiresInMinutes,
      appName: this.opts.appName,
    });

    await sender.send({ to: email, subject, html, text, from: this.opts.from });
    return { expiresAt };
  }

  /** Verify a submitted code and resolve/create the user (merge-by-email). */
  async verify(input: VerifyCodeInput): Promise<EmailCodeVerifyResult> {
    const email = normalize(input.email);
    const { engine } = this.opts;

    await engine.verifyCode({ identifier: email, code: input.code, purpose: PURPOSE });

    const { user, created } = await engine.resolveUser({
      email,
      emailVerified: true,
      provider: PROVIDER,
      providerAccountId: email,
    });
    return { user, created };
  }
}

function normalize(email: string): string {
  return email.trim().toLowerCase();
}

/** Compute whole minutes between the engine's clock and `expiresAt`. */
export function minutesUntil(expiresAt: Date, engine: RadonEngine): number {
  const nowMs = engine.config.now().getTime();
  return Math.max(1, Math.round((expiresAt.getTime() - nowMs) / 60000));
}
