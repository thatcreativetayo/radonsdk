import { BaseProvider } from "../core/base-provider.js";
import { NetworkError } from "../errors.js";
import { signV4 } from "../core/aws-sigv4.js";
import type { AwsCredentials } from "../core/aws-sigv4.js";
import { addressEmail, formatAddress, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { EmailMessage, SendResult } from "../core/types.js";

/**
 * Amazon Pinpoint adapter — https://docs.aws.amazon.com/pinpoint/latest/apireference/
 *
 * Sends transactional email through Pinpoint's `SendMessages` API over `fetch`
 * with the shared hand-rolled SigV4 signer (`core/aws-sigv4.js`, service
 * `mobiletargeting`) — no `@aws-sdk/*` dependency. Pinpoint's `SimpleEmail` has no
 * attachments/cc/bcc, so those capabilities are false (honest, not stubbed).
 *
 * Credentials: `accessKeyId`/`secretAccessKey` (+ optional `sessionToken`) from
 * options, then `RADON_PINPOINT_*`, then `AWS_*`. Region: `region` /
 * `RADON_PINPOINT_REGION` / `AWS_REGION`. Project: `applicationId` /
 * `RADON_PINPOINT_APPLICATION_ID`.
 */
export class PinpointProvider extends BaseProvider {
  readonly name = "pinpoint";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false,
    templates: false,
    attachments: false,
    webhooks: false, // Pinpoint streams events via Kinesis/SNS, not simple signed webhooks
    webhookSignature: false,
    tags: false,
    scheduling: false,
    cc: false,
    bcc: false,
    replyTo: true,
  };

  private get region(): string {
    return (
      (this.options["region"] as string | undefined) ??
      process.env.RADON_PINPOINT_REGION ??
      process.env.AWS_REGION ??
      "us-east-1"
    );
  }

  private get endpoint(): string {
    return `https://pinpoint.${this.region}.amazonaws.com`;
  }

  private credentials(): AwsCredentials {
    const accessKeyId = this.optionalCredential("accessKeyId") ?? process.env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey =
      this.optionalCredential("secretAccessKey") ?? process.env.AWS_SECRET_ACCESS_KEY ?? "";
    const sessionToken =
      this.optionalCredential("sessionToken") ?? process.env.AWS_SESSION_TOKEN ?? undefined;
    if (!accessKeyId || !secretAccessKey) {
      throw new NetworkError(
        this.name,
        "Missing AWS credentials. Set accessKeyId/secretAccessKey in the provider config, " +
          "or the RADON_PINPOINT_ACCESS_KEY_ID / RADON_PINPOINT_SECRET_ACCESS_KEY (or AWS_*) env vars.",
      );
    }
    return { accessKeyId, secretAccessKey, sessionToken };
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const applicationId = this.credential("applicationId");
    const simpleEmail: Record<string, unknown> = {
      Subject: { Data: message.subject ?? "" },
    };
    if (message.html) simpleEmail["HtmlPart"] = { Data: message.html };
    if (message.text) simpleEmail["TextPart"] = { Data: message.text };

    const emailMessage: Record<string, unknown> = {
      FromAddress: formatAddress(this.resolveFrom(message)),
      SimpleEmail: simpleEmail,
    };
    if (message.replyTo) emailMessage["ReplyToAddresses"] = [formatAddress(message.replyTo)];

    const addresses: Record<string, { ChannelType: string }> = {};
    for (const r of toRecipientArray(message.to)) addresses[addressEmail(r)] = { ChannelType: "EMAIL" };

    const body: Record<string, unknown> = {
      MessageConfiguration: { EmailMessage: emailMessage },
      Addresses: addresses,
      ...(message.providerOptions ?? {}),
    };
    const json = JSON.stringify(body);
    const path = `/v1/apps/${encodeURIComponent(applicationId)}/messages`;
    const url = `${this.endpoint}${path}`;

    const signed = signV4({
      method: "POST",
      url,
      region: this.region,
      service: "mobiletargeting",
      credentials: this.credentials(),
      body: json,
      headers: { "Content-Type": "application/json" },
      date: this.now(),
    });
    delete signed["Host"];

    const res = await this.http(this.endpoint).request<PinpointResponse>(path, {
      method: "POST",
      body: json,
      headers: signed,
    });

    const results = res.MessageResponse?.Result ?? {};
    const firstEmail = toRecipientArray(message.to).map(addressEmail)[0];
    const result = firstEmail ? results[firstEmail] : Object.values(results)[0];
    return {
      id: result?.MessageId,
      provider: this.name,
      status: "queued",
      accepted: Object.entries(results)
        .filter(([, r]) => r.DeliveryStatus === "SUCCESSFUL" || r.DeliveryStatus === undefined)
        .map(([email]) => email),
      raw: res,
    };
  }

  override native() {
    return { region: this.region, endpoint: this.endpoint, credentials: this.credentials() };
  }
}

// ── Minimal Pinpoint response shape (not exhaustive). ────────────────────────
interface PinpointResponse {
  MessageResponse?: {
    ApplicationId?: string;
    RequestId?: string;
    Result?: Record<string, { MessageId?: string; DeliveryStatus?: string; StatusMessage?: string }>;
  };
}
