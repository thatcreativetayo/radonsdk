import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { ResendProvider } from "../../src/providers/resend.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { apiKey: "re_test_123", webhookSecret: "whsec_c2VjcmV0" }; // secret = base64("secret")

describe("ResendProvider.send", () => {
  it("posts to /emails with bearer auth and a normalized body", async () => {
    const mock = new MockFetch([
      { url: "/emails", method: "POST", response: { json: { id: "email_1" } } },
    ]);
    const resend = new ResendProvider(mockContext(mock, CREDS));

    const result = await resend.send({
      to: "ada@example.com",
      from: "Acme <hello@acme.com>",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      cc: [{ email: "cc@example.com", name: "CC" }],
      replyTo: "reply@acme.com",
      tags: ["welcome"],
    });

    expect(mock.last.url).toBe("https://api.resend.com/emails");
    expect(mock.last.headers["authorization"]).toBe("Bearer re_test_123");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["from"]).toBe("Acme <hello@acme.com>");
    expect(body["to"]).toEqual(["ada@example.com"]);
    expect(body["cc"]).toEqual(["CC <cc@example.com>"]);
    expect(body["reply_to"]).toBe("reply@acme.com");
    expect(body["tags"]).toEqual([{ name: "welcome", value: "welcome" }]);

    expect(result.id).toBe("email_1");
    expect(result.provider).toBe("resend");
    expect(result.status).toBe("queued");
    expect(result.accepted).toEqual(["ada@example.com"]);
  });

  it("marks scheduled sends and encodes attachments as base64", async () => {
    const mock = new MockFetch([{ url: "/emails", response: { json: { id: "email_2" } } }]);
    const resend = new ResendProvider(mockContext(mock, CREDS));
    const result = await resend.send({
      to: "ada@example.com",
      subject: "Report",
      text: "see attached",
      sendAt: new Date("2026-02-01T09:00:00Z"),
      attachments: [{ filename: "a.txt", content: Buffer.from("hello") }],
    });
    const body = mock.last.body as Record<string, unknown>;
    expect(body["scheduled_at"]).toBe("2026-02-01T09:00:00.000Z");
    const attachments = body["attachments"] as Array<Record<string, unknown>>;
    expect(attachments[0]!["content"]).toBe(Buffer.from("hello").toString("base64"));
    expect(result.status).toBe("scheduled");
  });

  it("sends a native batch via /emails/batch", async () => {
    const mock = new MockFetch([
      { url: "/emails/batch", response: { json: { data: [{ id: "e1" }, { id: "e2" }] } } },
    ]);
    const resend = new ResendProvider(mockContext(mock, CREDS));
    const result = await resend.sendBatch([
      { to: "a@example.com", subject: "1", text: "1" },
      { to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(result.batched).toBe(true);
    expect(result.results.map((r) => r.id)).toEqual(["e1", "e2"]);
  });

  it("surfaces a provider error as a typed ProviderApiError", async () => {
    const mock = new MockFetch([
      { url: "/emails", response: { status: 422, json: { message: "Invalid `to` field", name: "validation_error" } } },
    ]);
    const resend = new ResendProvider(mockContext(mock, CREDS));
    await expect(resend.send({ to: "bad", subject: "x", text: "x" })).rejects.toMatchObject({
      provider: "resend",
      status: 422,
    });
  });
});

describe("ResendProvider.parseWebhook (Svix)", () => {
  function sign(body: string, id = "msg_1", timestamp = "1700000000"): Record<string, string> {
    const secretBytes = Buffer.from("c2VjcmV0", "base64");
    const sig = createHmac("sha256", secretBytes).update(`${id}.${timestamp}.${body}`).digest("base64");
    return {
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": `v1,${sig}`,
    };
  }

  it("verifies a valid Svix signature and normalizes the event", async () => {
    const resend = new ResendProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({
      type: "email.delivered",
      created_at: "2026-01-01T00:00:00Z",
      data: { email_id: "email_1", to: ["ada@example.com"] },
    });
    const events = resend.parseWebhook({ body, headers: sign(body) });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("delivered");
    expect(events[0]!.provider).toBe("resend");
    expect(events[0]!.messageId).toBe("email_1");
    expect(events[0]!.recipient).toBe("ada@example.com");
  });

  it("maps a bounce with a hard/soft classification", async () => {
    const resend = new ResendProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({
      type: "email.bounced",
      data: { email_id: "e", to: ["x@example.com"], bounce: { type: "Permanent", message: "no such user" } },
    });
    const events = resend.parseWebhook({ body, headers: sign(body) });
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.bounce).toEqual({ type: "hard", reason: "no such user" });
  });

  it("rejects a tampered body", () => {
    const resend = new ResendProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({ type: "email.delivered", data: {} });
    const headers = sign(body);
    const tampered = body.replace("delivered", "opened");
    expect(() => resend.parseWebhook({ body: tampered, headers })).toThrow(WebhookSignatureError);
  });
});
