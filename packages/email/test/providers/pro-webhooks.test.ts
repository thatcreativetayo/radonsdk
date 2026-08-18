import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { PostmarkProvider } from "../../src/providers/postmark.js";
import { MailgunProvider } from "../../src/providers/mailgun.js";
import { BrevoProvider } from "../../src/providers/brevo.js";
import { MailjetProvider } from "../../src/providers/mailjet.js";
import { SparkPostProvider } from "../../src/providers/sparkpost.js";
import { MailerSendProvider } from "../../src/providers/mailersend.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

describe("PostmarkProvider", () => {
  it("sends via /email with the server-token header and one tag", async () => {
    const mock = new MockFetch([{ url: "/email", method: "POST", response: { json: { MessageID: "pm-1", ErrorCode: 0 } } }]);
    const pm = new PostmarkProvider(mockContext(mock, { serverToken: "tok" }));
    const r = await pm.send({ to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>", tags: ["welcome"] });
    expect(mock.last.url).toBe("https://api.postmarkapp.com/email");
    expect(mock.last.headers["x-postmark-server-token"]).toBe("tok");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["Tag"]).toBe("welcome");
    expect(body["MessageStream"]).toBe("outbound");
    expect(r.id).toBe("pm-1");
  });

  it("throws when Postmark returns a non-zero ErrorCode on a 200", async () => {
    const mock = new MockFetch([{ url: "/email", response: { status: 200, json: { ErrorCode: 406, Message: "Inactive recipient" } } }]);
    const pm = new PostmarkProvider(mockContext(mock, { serverToken: "tok" }));
    await expect(pm.send({ to: "x@example.com", subject: "x", text: "x" })).rejects.toMatchObject({
      provider: "postmark",
      providerCode: "406",
    });
  });

  it("sends a native batch and normalizes an (unsigned) delivery webhook", async () => {
    const mock = new MockFetch([{ url: "/email/batch", response: { json: [{ MessageID: "a", ErrorCode: 0 }, { MessageID: "b", ErrorCode: 0 }] } }]);
    const pm = new PostmarkProvider(mockContext(mock, { serverToken: "tok" }));
    const batch = await pm.sendBatch([
      { to: "a@example.com", subject: "1", text: "1" },
      { to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(batch.batched).toBe(true);
    expect(batch.results.map((r) => r.id)).toEqual(["a", "b"]);

    const events = pm.parseWebhook({
      body: JSON.stringify({ RecordType: "Bounce", MessageID: "m1", Email: "x@example.com", Type: "HardBounce", Description: "bad" }),
      headers: {},
    });
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.bounce).toEqual({ type: "hard", reason: "bad" });
  });
});

describe("MailgunProvider", () => {
  it("sends form-encoded with basic auth to the domain endpoint", async () => {
    const mock = new MockFetch([{ url: "/messages", method: "POST", response: { json: { id: "<mg-1@acme>" , message: "Queued" } } }]);
    const mg = new MailgunProvider(mockContext(mock, { apiKey: "key-123", domain: "mg.acme.com" }));
    const r = await mg.send({ to: "ada@example.com", subject: "Hi", text: "Hi" });
    expect(mock.last.url).toBe("https://api.mailgun.net/v3/mg.acme.com/messages");
    expect(mock.last.headers["authorization"]).toBe(`Basic ${Buffer.from("api:key-123").toString("base64")}`);
    const body = mock.last.body as Record<string, string>;
    expect(body["from"]).toBe("Acme <hello@acme.com>");
    expect(body["to"]).toBe("ada@example.com");
    expect(r.id).toBe("<mg-1@acme>");
  });

  it("uses the EU base URL when region is eu, and multipart for attachments", async () => {
    const mock = new MockFetch([{ url: "/messages", response: { json: { id: "x" } } }]);
    const mg = new MailgunProvider(mockContext(mock, { apiKey: "k", domain: "d.com", region: "eu" }));
    await mg.send({ to: "a@example.com", subject: "s", text: "t", attachments: [{ filename: "f.txt", content: Buffer.from("hi") }] });
    expect(mock.last.url).toBe("https://api.eu.mailgun.net/v3/d.com/messages");
    const body = mock.last.body as Record<string, unknown>;
    // multipart: recorded as a flattened object; the attachment field is present.
    expect(body["attachment"]).toBeDefined();
  });

  it("verifies an HMAC-signed webhook and normalizes a temporary failure to deferred", () => {
    const secret = "wh-key";
    const mg = new MailgunProvider(mockContext(new MockFetch([]), { apiKey: "k", domain: "d", webhookSecret: secret }));
    const timestamp = "1700000000";
    const token = "abc";
    const signature = createHmac("sha256", secret).update(`${timestamp}${token}`).digest("hex");
    const body = JSON.stringify({
      signature: { timestamp, token, signature },
      "event-data": { event: "failed", severity: "temporary", recipient: "x@example.com", reason: "greylisted" },
    });
    const events = mg.parseWebhook({ body, headers: {} });
    expect(events[0]!.type).toBe("deferred");
    expect(events[0]!.recipient).toBe("x@example.com");
  });

  it("rejects a webhook with a bad signature", () => {
    const mg = new MailgunProvider(mockContext(new MockFetch([]), { apiKey: "k", domain: "d", webhookSecret: "right" }));
    const body = JSON.stringify({ signature: { timestamp: "1", token: "t", signature: "deadbeef" }, "event-data": {} });
    expect(() => mg.parseWebhook({ body, headers: {} })).toThrow(WebhookSignatureError);
  });
});

describe("BrevoProvider", () => {
  it("sends with the api-key header and {email,name} sender", async () => {
    const mock = new MockFetch([{ url: "/v3/smtp/email", response: { json: { messageId: "<br-1>" } } }]);
    const brevo = new BrevoProvider(mockContext(mock, { apiKey: "xkeysib-1" }));
    const r = await brevo.send({ to: { email: "ada@example.com", name: "Ada" }, subject: "Hi", html: "<p>Hi</p>" });
    expect(mock.last.headers["api-key"]).toBe("xkeysib-1");
    const body = mock.last.body as Record<string, any>;
    expect(body.sender).toEqual({ email: "hello@acme.com", name: "Acme" });
    expect(body.to).toEqual([{ email: "ada@example.com", name: "Ada" }]);
    expect(r.id).toBe("<br-1>");
  });

  it("normalizes an (unsigned) Brevo bounce webhook", () => {
    const brevo = new BrevoProvider(mockContext(new MockFetch([]), { apiKey: "k" }));
    const events = brevo.parseWebhook({
      body: JSON.stringify({ event: "hard_bounce", email: "x@example.com", "message-id": "m", reason: "unknown user" }),
      headers: {},
    });
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.bounce).toEqual({ type: "hard", reason: "unknown user" });
  });
});

describe("MailjetProvider", () => {
  it("sends via v3.1 with the Messages array and basic auth", async () => {
    const mock = new MockFetch([
      { url: "/v3.1/send", response: { json: { Messages: [{ Status: "success", To: [{ Email: "ada@example.com", MessageID: 111 }] }] } } },
    ]);
    const mj = new MailjetProvider(mockContext(mock, { apiKey: "pub", secretKey: "sec" }));
    const r = await mj.send({ to: "ada@example.com", subject: "Hi", text: "Hi" });
    expect(mock.last.headers["authorization"]).toBe(`Basic ${Buffer.from("pub:sec").toString("base64")}`);
    const body = mock.last.body as Record<string, any>;
    expect(body.Messages[0].To).toEqual([{ Email: "ada@example.com" }]);
    expect(r.id).toBe("111");
  });

  it("sends a native batch (one request, N Messages)", async () => {
    const mock = new MockFetch([
      { url: "/v3.1/send", response: { json: { Messages: [{ To: [{ Email: "a@example.com", MessageID: 1 }] }, { To: [{ Email: "b@example.com", MessageID: 2 }] }] } } },
    ]);
    const mj = new MailjetProvider(mockContext(mock, { apiKey: "pub", secretKey: "sec" }));
    const batch = await mj.sendBatch([
      { to: "a@example.com", subject: "1", text: "1" },
      { to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(mock.requests).toHaveLength(1); // one request for the whole batch
    expect(batch.batched).toBe(true);
    expect(batch.results.map((r) => r.id)).toEqual(["1", "2"]);
  });

  it("normalizes an array of (unsigned) Mailjet events", () => {
    const mj = new MailjetProvider(mockContext(new MockFetch([]), { apiKey: "p", secretKey: "s" }));
    const events = mj.parseWebhook({
      body: JSON.stringify([
        { event: "sent", email: "a@example.com", MessageID: 1 },
        { event: "bounce", email: "b@example.com", MessageID: 2, hard_bounce: true, error: "bad" },
      ]),
      headers: {},
    });
    expect(events.map((e) => e.type)).toEqual(["delivered", "bounced"]);
    expect(events[1]!.bounce).toEqual({ type: "hard", reason: "bad" });
  });
});

describe("SparkPostProvider", () => {
  it("sends a transmission with content + recipients", async () => {
    const mock = new MockFetch([
      { url: "/api/v1/transmissions", response: { json: { results: { id: "sp-1", total_accepted_recipients: 1 } } } },
    ]);
    const sp = new SparkPostProvider(mockContext(mock, { apiKey: "sp-key" }));
    const r = await sp.send({ to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>" });
    expect(mock.last.headers["authorization"]).toBe("sp-key");
    const body = mock.last.body as Record<string, any>;
    expect(body.content.from).toEqual({ email: "hello@acme.com", name: "Acme" });
    expect(body.recipients[0].address).toEqual({ email: "ada@example.com" });
    expect(r.id).toBe("sp-1");
  });

  it("normalizes a nested msys delivery event", () => {
    const sp = new SparkPostProvider(mockContext(new MockFetch([]), { apiKey: "k" }));
    const events = sp.parseWebhook({
      body: JSON.stringify([{ msys: { message_event: { type: "delivery", rcpt_to: "x@example.com", message_id: "m1" } } }]),
      headers: {},
    });
    expect(events[0]!.type).toBe("delivered");
    expect(events[0]!.recipient).toBe("x@example.com");
  });
});

describe("MailerSendProvider", () => {
  it("reads the id from X-Message-Id and maps send_at", async () => {
    const mock = new MockFetch([{ url: "/v1/email", response: { status: 202, text: "", headers: { "x-message-id": "ms-1" } } }]);
    const ms = new MailerSendProvider(mockContext(mock, { apiKey: "ms-key" }));
    const r = await ms.send({ to: "ada@example.com", subject: "Hi", text: "Hi", sendAt: new Date("2026-03-01T00:00:00Z") });
    const body = mock.last.body as Record<string, any>;
    expect(body.send_at).toBe(Math.floor(new Date("2026-03-01T00:00:00Z").getTime() / 1000));
    expect(r.id).toBe("ms-1");
    expect(r.status).toBe("scheduled");
  });

  it("verifies an HMAC 'Signature' webhook and maps activity types", () => {
    const secret = "ms-secret";
    const ms = new MailerSendProvider(mockContext(new MockFetch([]), { apiKey: "k", webhookSecret: secret }));
    const body = JSON.stringify({ type: "activity.hard_bounced", data: { email: { recipient: { email: "x@example.com" } } } });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const events = ms.parseWebhook({ body, headers: { signature } });
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.recipient).toBe("x@example.com");
  });
});
