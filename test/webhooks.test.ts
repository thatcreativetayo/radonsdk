import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { RadonEmail } from "../src/core/email.js";
import { registerProvider } from "../src/core/registry.js";
import { InvalidConfigError, SendError, UnsupportedOperationError } from "../src/errors.js";
import type { EmailMessage, SendResult } from "../src/core/types.js";
import type { ProviderOptions } from "../src/core/config.js";
import { FakeProvider, FAKE_CAPABILITIES } from "./helpers.js";

// A provider with no native batch (facade must fall back to sequential).
class NoBatchProvider extends FakeProvider {
  override readonly capabilities = { ...FAKE_CAPABILITIES, batch: false };
}
// A provider with no delivery webhooks (router must raise UnsupportedOperationError).
class NoWebhookProvider extends FakeProvider {
  override readonly capabilities = { ...FAKE_CAPABILITIES, webhooks: false, webhookSignature: false };
  override parseWebhook = undefined as never;
}
// A provider whose send always throws (to exercise onError + rethrow).
class ThrowingProvider extends FakeProvider {
  override async send(_message: EmailMessage): Promise<SendResult> {
    throw new SendError("kaboom", { provider: this.name });
  }
}

// Register each behavior under its own stable slug (custom registrations win over
// built-ins; vitest isolates the module registry per file).
registerProvider("resend", async () => FakeProvider); // free, full-featured
registerProvider("sendgrid", async () => FakeProvider); // free, full-featured
registerProvider("nobatch", async () => NoBatchProvider); // pro (not in FREE set)
registerProvider("nowebhook", async () => NoWebhookProvider); // pro
registerProvider("throwing", async () => ThrowingProvider); // pro

function licenseFetch(): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ valid: true, email: "dev@radon.test" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
}

function sign(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

async function licensedEmail(providers: Partial<Record<string, ProviderOptions>>, defaultProvider?: string) {
  const email = new RadonEmail({
    providers,
    defaultProvider,
    defaultFrom: "a@acme.com",
    license: { key: "radon_ok", fetch: licenseFetch(), watermark: false },
  });
  await email.init();
  return email;
}

describe("RadonEmail.webhooks.handle", () => {
  it("verifies + normalizes an inbound webhook and dispatches to hooks", async () => {
    const email = await licensedEmail({ resend: { webhookSecret: "shh" } });
    const seen: string[] = [];
    email.on("onEmailEvent", (e) => void seen.push(`event:${e.type}`));
    email.on("onBounced", (e) => void seen.push(`bounced:${e.recipient}`));

    const body = JSON.stringify({ id: "evt_1", event: "bounced", recipient: "ada@example.com", message_id: "m1" });
    const events = await email.webhooks.handle({
      body,
      headers: { "x-fake-signature": sign(body, "shh") },
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.recipient).toBe("ada@example.com");
    expect(seen).toContain("event:bounced");
    expect(seen).toContain("bounced:ada@example.com");
  });

  it("does not dispatch when dispatch:false", async () => {
    const email = await licensedEmail({ resend: { webhookSecret: "shh" } });
    let fired = false;
    email.on("onEmailEvent", () => void (fired = true));
    const body = JSON.stringify({ id: "e", event: "delivered", recipient: "x@example.com" });
    const events = await email.webhooks.handle(
      { body, headers: { "x-fake-signature": sign(body, "shh") } },
      { dispatch: false },
    );
    expect(events).toHaveLength(1);
    expect(fired).toBe(false);
  });

  it("requires an explicit provider when several are configured", async () => {
    const email = await licensedEmail({ resend: { webhookSecret: "shh" }, sendgrid: { webhookSecret: "shh" } });
    await expect(email.webhooks.handle({ body: "{}", headers: {} })).rejects.toBeInstanceOf(
      InvalidConfigError,
    );
  });

  it("raises UnsupportedOperationError for a provider without webhooks", async () => {
    const email = await licensedEmail({ nowebhook: {} });
    await expect(email.webhooks.handle({ body: "{}", headers: {} })).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });
});

describe("RadonEmail — send middleware + hooks", () => {
  it("runs send middleware (onion order) and fires onSent", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    const order: string[] = [];
    email.useMiddleware(async (message, next) => {
      order.push("outer:before");
      const tagged = { ...message, tags: [...(message.tags ?? []), "mw"] };
      const r = await next(tagged);
      order.push("outer:after");
      return r;
    });
    email.on("onSent", (r) => void order.push(`sent:${r.provider}`));

    await email.send({ to: "ada@example.com", subject: "Hi", text: "Hi" });
    const provider = (await email.provider("resend")) as unknown as FakeProvider;
    expect(provider.sent[0]!.tags).toContain("mw"); // middleware mutated the message
    expect(order).toEqual(["outer:before", "sent:fake", "outer:after"]);
  });

  it("fires onError and re-throws when the provider send throws", async () => {
    const email = await licensedEmail({ throwing: {} });
    let errored = false;
    email.on("onError", () => void (errored = true));
    await expect(email.send({ to: "a@example.com", subject: "x", text: "x" })).rejects.toThrow("kaboom");
    expect(errored).toBe(true);
  });
});

describe("RadonEmail — sequential batch fallback", () => {
  it("falls back to sequential sends for a provider without a native batch", async () => {
    const email = await licensedEmail({ nobatch: {} });
    const result = await email.sendBatch([
      { to: "a@example.com", subject: "1", text: "1" },
      { to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(result.batched).toBe(false); // fell back to sequential
    expect(result.results).toHaveLength(2);
  });

  it("uses the native batch when the provider has one", async () => {
    const email = await licensedEmail({ resend: {} });
    const result = await email.sendBatch([{ to: "a@example.com", subject: "1", text: "1" }]);
    expect(result.batched).toBe(true);
  });
});
