import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { SendError } from "../errors.js";
import { addressEmail, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { EmailMessage, SendResult } from "../core/types.js";

/**
 * Termii adapter — https://developers.termii.com
 *
 * Termii is a leading African (Nigeria-first) messaging platform. Radon treats it
 * as a **first-class** email provider, not a Western-SDK afterthought — but built
 * honestly to Termii's real API, which is transactional-template / OTP oriented
 * rather than arbitrary-HTML. Sends go through one of two documented endpoints,
 * both keyed by an `email_configuration_id` (the SMTP configuration you set up in
 * the Termii dashboard):
 *
 *  - **Template** (`/api/templates/send-email`) — the default path: a Termii
 *    `template_id` plus `subject` and `variables`. Pass the template id via the
 *    escape hatch: `providerOptions: { templateId: "…" }`.
 *  - **OTP** (`/api/email/otp/send`) — a one-time code email: pass
 *    `providerOptions: { code: "123456" }`.
 *
 * Because Termii has no arbitrary-body send, a message with neither a template id
 * nor an OTP code throws a clear {@link SendError} (the suite's "no silent stub"
 * rule) rather than pretending to send. Attachments and (email) delivery webhooks
 * aren't part of Termii's email API, so those capabilities are false.
 *
 * Credentials: `apiKey` / `RADON_TERMII_API_KEY`. Config id: `emailConfigurationId`
 * / `RADON_TERMII_EMAIL_CONFIGURATION_ID` (or per-message via `providerOptions`).
 * Base URL: `baseUrl` option, default `https://api.ng.termii.com`.
 */
export class TermiiProvider extends BaseProvider {
  readonly name = "termii";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // no bulk email endpoint → sequential fallback
    templates: true, // native Termii templates, via the escape hatch
    attachments: false, // Termii's email API carries no attachments
    webhooks: false, // Termii has no signed email delivery webhook to normalize
    webhookSignature: false,
    tags: false,
    scheduling: false,
    cc: false,
    bcc: false,
    replyTo: false,
  };

  private client(): HttpClient {
    const baseUrl = (this.options["baseUrl"] as string | undefined) ?? "https://api.ng.termii.com";
    return this.http(baseUrl);
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const apiKey = this.credential("apiKey");
    const configId =
      this.optionalCredential("emailConfigurationId") ??
      (message.providerOptions?.["emailConfigurationId"] as string | undefined);
    if (!configId) {
      throw new SendError(
        "Termii requires an `email_configuration_id`. Set it in the provider config " +
          "(emailConfigurationId / RADON_TERMII_EMAIL_CONFIGURATION_ID) or per message " +
          "via providerOptions.emailConfigurationId.",
        { provider: this.name },
      );
    }

    const to = toRecipientArray(message.to);
    if (to.length !== 1) {
      throw new SendError("Termii sends to exactly one recipient per request.", {
        provider: this.name,
      });
    }
    const email = addressEmail(to[0]!);
    const opts = message.providerOptions ?? {};
    const code = opts["code"] as string | undefined;
    const templateId = opts["templateId"] as string | undefined;

    // ── OTP-code email ────────────────────────────────────────────────────
    if (code) {
      const res = await this.client().request<TermiiResponse>("/api/email/otp/send", {
        method: "POST",
        json: {
          api_key: apiKey,
          email_address: email,
          code,
          email_configuration_id: configId,
        },
      });
      return this.toResult(res, email);
    }

    // ── Template email (the default path) ───────────────────────────────────
    if (templateId) {
      const variables = { ...(message.variables ?? {}), ...(opts["variables"] as object | undefined) };
      const res = await this.client().request<TermiiResponse>("/api/templates/send-email", {
        method: "POST",
        json: {
          api_key: apiKey,
          email,
          email_configuration_id: configId,
          template_id: templateId,
          subject: message.subject,
          variables,
        },
      });
      return this.toResult(res, email);
    }

    throw new SendError(
      "Termii email requires either a native template (providerOptions.templateId) or an " +
        "OTP code (providerOptions.code) — it has no arbitrary-body send. See the Termii section of the README.",
      { provider: this.name },
    );
  }

  override native(): HttpClient {
    return this.client();
  }

  private toResult(res: TermiiResponse, email: string): SendResult {
    return {
      id: res.message_id ?? res.messageId,
      provider: this.name,
      status: "queued",
      accepted: [email],
      raw: res,
    };
  }
}

// ── Minimal Termii response shape (not exhaustive). ──────────────────────────
interface TermiiResponse {
  code?: string;
  message_id?: string;
  messageId?: string;
  message?: string;
  balance?: number;
}
