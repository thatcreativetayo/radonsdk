import { BaseProvider } from "../core/base-provider.js";
import { HttpClient } from "../core/http.js";
import { SendError } from "../errors.js";
import { addressEmail, attachmentBase64, guessContentType, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { EmailMessage, SendResult } from "../core/types.js";

/**
 * Loops adapter — https://loops.so/docs/api-reference
 *
 * Loops is a transactional-email platform built around **transactional templates**
 * created in its dashboard: a send targets a `transactionalId` and supplies
 * `dataVariables`, rather than an arbitrary HTML body. Radon maps to that reality
 * — pass the id via the escape hatch (`providerOptions.transactionalId`) and the
 * message's `variables` become `dataVariables`. A send without a transactional id
 * throws a clear {@link SendError} (no silent stub). Attachments are supported.
 *
 * Credentials: `apiKey` / `RADON_LOOPS_API_KEY`.
 */
export class LoopsProvider extends BaseProvider {
  readonly name = "loops";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false,
    templates: true, // transactional templates, via the escape hatch
    attachments: true,
    webhooks: false, // Loops has no signed delivery webhook to normalize
    webhookSignature: false,
    tags: false,
    scheduling: false,
    cc: false,
    bcc: false,
    replyTo: false,
  };

  private client(): HttpClient {
    return this.http("https://app.loops.so/api", {
      Authorization: `Bearer ${this.credential("apiKey")}`,
    });
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const to = toRecipientArray(message.to);
    if (to.length !== 1) {
      throw new SendError("Loops sends to exactly one recipient per request.", { provider: this.name });
    }
    const transactionalId = message.providerOptions?.["transactionalId"] as string | undefined;
    if (!transactionalId) {
      throw new SendError(
        "Loops requires a transactional template id (providerOptions.transactionalId); it has no " +
          "arbitrary-body send. See the Loops section of the README.",
        { provider: this.name },
      );
    }
    const dataVariables = {
      ...(message.variables ?? {}),
      ...(message.providerOptions?.["dataVariables"] as object | undefined),
    };
    const body: Record<string, unknown> = {
      transactionalId,
      email: addressEmail(to[0]!),
      dataVariables,
    };
    if (message.attachments?.length) {
      body["attachments"] = message.attachments.map((a) => ({
        filename: a.filename,
        contentType: a.contentType ?? guessContentType(a.filename),
        data: attachmentBase64(a.content),
      }));
    }
    const res = await this.client().request<{ success?: boolean; id?: string }>("/v1/transactional", {
      method: "POST",
      json: body,
    });
    return {
      id: res.id,
      provider: this.name,
      status: "queued",
      accepted: [addressEmail(to[0]!)],
      raw: res,
    };
  }

  override native(): HttpClient {
    return this.client();
  }
}
