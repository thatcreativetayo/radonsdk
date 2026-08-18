import { BaseProvider } from "../core/base-provider.js";
import { MissingDependencyError, SendError } from "../errors.js";
import { formatAddress, toRecipientArray } from "../core/types.js";
import type { ProviderCapabilities } from "../core/provider.js";
import type { Attachment, EmailMessage, SendResult } from "../core/types.js";

/**
 * Generic SMTP adapter (the fallback transport) — the one provider that isn't an
 * HTTP API. SMTP isn't HTTP, so this adapter uses **nodemailer**, imported lazily
 * and declared as an optional peer dependency: install it only if you use this
 * provider (`npm install nodemailer`). Every other Radon email provider is pure
 * `fetch` and needs nothing extra. This mirrors how `@radonsdk/auth`'s SES sender
 * lazily imports the AWS SDK.
 *
 * Credentials/host: `host`/`port`/`secure`/`user`/`pass` options, else
 * `RADON_SMTP_HOST` / `RADON_SMTP_PORT` / `RADON_SMTP_SECURE` / `RADON_SMTP_USER`
 * / `RADON_SMTP_PASS`. For tests (or a custom transport) inject a nodemailer-like
 * object via `options.transport`.
 */
export class SmtpProvider extends BaseProvider {
  readonly name = "smtp";
  readonly capabilities: ProviderCapabilities = {
    send: true,
    batch: false, // no bulk concept over SMTP → sequential fallback (reuses one connection pool)
    templates: false,
    attachments: true,
    webhooks: false, // SMTP has no delivery webhooks
    webhookSignature: false,
    tags: false,
    scheduling: false,
    cc: true,
    bcc: true,
    replyTo: true,
  };

  /** Cached transport promise (created once, reused for every send). */
  private transportPromise: Promise<SmtpTransport> | null = null;

  async send(message: EmailMessage): Promise<SendResult> {
    const transport = await this.transport();
    const mail: SmtpMailOptions = {
      from: formatAddress(this.resolveFrom(message)),
      to: toRecipientArray(message.to).map(formatAddress),
      subject: message.subject ?? "",
    };
    const cc = toRecipientArray(message.cc).map(formatAddress);
    const bcc = toRecipientArray(message.bcc).map(formatAddress);
    if (cc.length) mail.cc = cc;
    if (bcc.length) mail.bcc = bcc;
    if (message.replyTo) mail.replyTo = formatAddress(message.replyTo);
    if (message.text) mail.text = message.text;
    if (message.html) mail.html = message.html;
    if (message.headers) mail.headers = message.headers;
    if (message.attachments?.length) mail.attachments = message.attachments.map(toNodemailerAttachment);

    let info: SmtpSendInfo;
    try {
      info = await transport.sendMail(mail);
    } catch (err) {
      throw new SendError("SMTP send failed.", { provider: this.name, cause: err });
    }
    return {
      id: info.messageId,
      provider: this.name,
      status: "sent",
      accepted: (info.accepted ?? []).map(String),
      rejected: info.rejected?.length ? info.rejected.map(String) : undefined,
      raw: info,
    };
  }

  override native(): unknown {
    // Return the (promise of the) underlying nodemailer transport.
    return this.transport();
  }

  /** Resolve the transport once: an injected one, or a lazily-imported nodemailer transport. */
  private transport(): Promise<SmtpTransport> {
    if (!this.transportPromise) {
      this.transportPromise = this.createTransport();
    }
    return this.transportPromise;
  }

  private async createTransport(): Promise<SmtpTransport> {
    // Injected transport (tests, or a pre-built transporter).
    const injected = this.options["transport"] as SmtpTransport | undefined;
    if (injected && typeof injected.sendMail === "function") return injected;

    let nodemailer: { createTransport: (opts: unknown) => SmtpTransport };
    try {
      // @ts-ignore optional peer dependency, resolved at runtime only
      nodemailer = (await import("nodemailer")) as unknown as {
        createTransport: (opts: unknown) => SmtpTransport;
      };
    } catch {
      throw new MissingDependencyError("nodemailer", this.name);
    }
    // nodemailer may be the module namespace or have a default export.
    const create =
      nodemailer.createTransport ??
      (nodemailer as unknown as { default?: { createTransport: (o: unknown) => SmtpTransport } }).default
        ?.createTransport;
    if (!create) throw new MissingDependencyError("nodemailer", this.name);

    const port = Number(this.optionalCredential("port") ?? 587);
    const secureOpt = this.optionalCredential("secure");
    const secure = secureOpt !== undefined ? secureOpt === "true" || secureOpt === "1" : port === 465;
    const user = this.optionalCredential("user");
    const pass = this.optionalCredential("pass");

    return create.call(nodemailer, {
      host: this.credential("host"),
      port,
      secure,
      ...(user || pass ? { auth: { user, pass } } : {}),
      ...((this.options["transportOptions"] as object | undefined) ?? {}),
    });
  }
}

/** Map a Radon {@link Attachment} to nodemailer's attachment shape. */
function toNodemailerAttachment(a: Attachment): Record<string, unknown> {
  const base: Record<string, unknown> = {
    filename: a.filename,
    contentType: a.contentType,
    cid: a.contentId,
    contentDisposition: a.disposition,
  };
  if (typeof a.content === "string") {
    return { ...base, content: a.content, encoding: "base64" };
  }
  return { ...base, content: a.content };
}

// ── Structural types for nodemailer, so this module needs no @types at runtime. ─
interface SmtpMailOptions {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: Record<string, unknown>[];
}
interface SmtpSendInfo {
  messageId?: string;
  accepted?: unknown[];
  rejected?: unknown[];
}
export interface SmtpTransport {
  sendMail(mail: SmtpMailOptions): Promise<SmtpSendInfo>;
}
