import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { SendGridProvider } from "../../src/providers/sendgrid.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { apiKey: "SG.test123" };

describe("SendGridProvider.send", () => {
  it("posts a v3 mail-send body and reads the id from X-Message-Id", async () => {
    const mock = new MockFetch([
      {
        url: "/v3/mail/send",
        method: "POST",
        response: { status: 202, text: "", headers: { "x-message-id": "sg_msg_1" } },
      },
    ]);
    const sg = new SendGridProvider(mockContext(mock, CREDS));

    const result = await sg.send({
      to: { email: "ada@example.com", name: "Ada" },
      from: "Acme <hello@acme.com>",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      tags: ["welcome", "onboarding"],
    });

    expect(mock.last.url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(mock.last.headers["authorization"]).toBe("Bearer SG.test123");
    const body = mock.last.body as Record<string, unknown>;
    const personalizations = body["personalizations"] as Array<Record<string, unknown>>;
    expect(personalizations[0]!["to"]).toEqual([{ email: "ada@example.com", name: "Ada" }]);
    expect(body["from"]).toEqual({ email: "hello@acme.com", name: "Acme" });
    const content = body["content"] as Array<{ type: string; value: string }>;
    expect(content).toEqual([
      { type: "text/plain", value: "Hi" },
      { type: "text/html", value: "<p>Hi</p>" },
    ]);
    expect(body["categories"]).toEqual(["welcome", "onboarding"]);

    expect(result.id).toBe("sg_msg_1");
    expect(result.provider).toBe("sendgrid");
  });

  it("wires native dynamic templates from providerOptions (escape hatch)", async () => {
    const mock = new MockFetch([
      { url: "/v3/mail/send", response: { status: 202, text: "", headers: { "x-message-id": "sg_2" } } },
    ]);
    const sg = new SendGridProvider(mockContext(mock, CREDS));
    await sg.send({
      to: "ada@example.com",
      subject: "ignored when template supplies it",
      providerOptions: {
        templateId: "d-abc123",
        dynamicTemplateData: { name: "Ada", plan: "Pro" },
      },
    });
    const body = mock.last.body as Record<string, unknown>;
    expect(body["template_id"]).toBe("d-abc123");
    const personalizations = body["personalizations"] as Array<Record<string, unknown>>;
    expect(personalizations[0]!["dynamic_template_data"]).toEqual({ name: "Ada", plan: "Pro" });
    // No hardcoded empty content part when a template is supplying the body.
    expect(body["content"]).toBeUndefined();
  });

  it("surfaces a 401 as an authentication error", async () => {
    const mock = new MockFetch([{ url: "/v3/mail/send", response: { status: 401, json: { errors: [{ message: "bad key" }] } } }]);
    const sg = new SendGridProvider(mockContext(mock, CREDS));
    await expect(sg.send({ to: "a@example.com", subject: "x", text: "x" })).rejects.toMatchObject({
      code: "authentication_failed",
      status: 401,
    });
  });
});

describe("SendGridProvider.parseWebhook (ECDSA)", () => {
  // A real SendGrid verification key is a base64 DER (SPKI) P-256 public key; the
  // signature is base64 DER ECDSA over `timestamp + rawBody`. Generate a keypair
  // to sign fixtures exactly as SendGrid would.
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const verificationKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");

  function signEvent(body: string, timestamp: string, key: KeyObject): string {
    return cryptoSign("sha256", Buffer.from(timestamp + body, "utf8"), {
      key,
      dsaEncoding: "der",
    }).toString("base64");
  }

  it("verifies a valid ECDSA signature and normalizes the event array", () => {
    const sg = new SendGridProvider(mockContext(new MockFetch([]), { ...CREDS, webhookVerificationKey: verificationKey }));
    const body = JSON.stringify([
      { email: "ada@example.com", event: "delivered", timestamp: 1735689600, sg_message_id: "m1", sg_event_id: "e1" },
      { email: "bo@example.com", event: "open", timestamp: 1735689601, sg_message_id: "m2", sg_event_id: "e2" },
    ]);
    const ts = "1735689600";
    const events = sg.parseWebhook(
      { body, headers: { "x-twilio-email-event-webhook-signature": signEvent(body, ts, privateKey), "x-twilio-email-event-webhook-timestamp": ts } },
    );
    expect(events).toHaveLength(2);
    expect(events[0]!.type).toBe("delivered");
    expect(events[0]!.recipient).toBe("ada@example.com");
    expect(events[1]!.type).toBe("opened");
  });

  it("rejects a bad signature", () => {
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const sg = new SendGridProvider(mockContext(new MockFetch([]), { ...CREDS, webhookVerificationKey: verificationKey }));
    const body = JSON.stringify([{ email: "x@example.com", event: "delivered" }]);
    const ts = "1735689600";
    // Sign with the WRONG private key.
    const sig = signEvent(body, ts, other.privateKey);
    expect(() =>
      sg.parseWebhook({ body, headers: { "x-twilio-email-event-webhook-signature": sig, "x-twilio-email-event-webhook-timestamp": ts } }),
    ).toThrow(WebhookSignatureError);
  });
});

describe("SendGridProvider capabilities", () => {
  it("declares no native batch (facade falls back to sequential)", () => {
    const sg = new SendGridProvider(mockContext(new MockFetch([]), CREDS));
    expect(sg.capabilities.batch).toBe(false);
    expect(sg.capabilities.templates).toBe(true);
  });
});
