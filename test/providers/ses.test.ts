import { describe, expect, it } from "vitest";
import { generateKeyPairSync, createSign } from "node:crypto";
import { SesProvider } from "../../src/providers/ses.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = {
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secretExample",
  region: "us-east-1",
};

describe("SesProvider.send", () => {
  it("signs the request with SigV4 and posts a Content.Simple body", async () => {
    const mock = new MockFetch([
      { url: "/v2/email/outbound-emails", method: "POST", response: { json: { MessageId: "ses-1" } } },
    ]);
    const ses = new SesProvider(mockContext(mock, CREDS));

    const result = await ses.send({
      to: "ada@example.com",
      from: "hello@acme.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });

    expect(mock.last.url).toBe("https://email.us-east-1.amazonaws.com/v2/email/outbound-emails");
    const auth = mock.last.headers["authorization"]!;
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/ses\/aws4_request/);
    expect(auth).toContain("SignedHeaders=");
    expect(auth).toContain("Signature=");
    expect(mock.last.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);

    const body = mock.last.body as Record<string, any>;
    expect(body.FromEmailAddress).toBe("hello@acme.com");
    expect(body.Destination.ToAddresses).toEqual(["ada@example.com"]);
    expect(body.Content.Simple.Subject.Data).toBe("Hi");
    expect(body.Content.Simple.Body.Html.Data).toBe("<p>Hi</p>");
    expect(result.id).toBe("ses-1");
    expect(result.provider).toBe("ses");
    expect(result.status).toBe("sent");
  });

  it("builds a raw MIME message when attachments are present", async () => {
    const mock = new MockFetch([
      { url: "/v2/email/outbound-emails", response: { json: { MessageId: "ses-2" } } },
    ]);
    const ses = new SesProvider(mockContext(mock, CREDS));
    await ses.send({
      to: "ada@example.com",
      subject: "Report",
      text: "see attached",
      attachments: [{ filename: "report.txt", content: Buffer.from("data") }],
    });
    const body = mock.last.body as Record<string, any>;
    expect(body.Content.Raw).toBeDefined();
    expect(body.Content.Simple).toBeUndefined();
    const mime = Buffer.from(body.Content.Raw.Data, "base64").toString("utf8");
    expect(mime).toContain("multipart/mixed");
    expect(mime).toContain('filename="report.txt"');
    expect(mime).toContain(Buffer.from("data").toString("base64"));
  });

  it("reads credentials from AWS_* env vars as a fallback", async () => {
    const mock = new MockFetch([{ url: "/v2/email/outbound-emails", response: { json: { MessageId: "ses-3" } } }]);
    const prev = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = "AKIAENV";
    process.env.AWS_SECRET_ACCESS_KEY = "envsecret";
    try {
      const ses = new SesProvider(mockContext(mock, { region: "eu-west-1" }));
      await ses.send({ to: "a@example.com", from: "h@acme.com", subject: "x", text: "x" });
      expect(mock.last.url).toContain("email.eu-west-1.amazonaws.com");
      expect(mock.last.headers["authorization"]).toContain("Credential=AKIAENV/");
    } finally {
      process.env = prev;
    }
  });
});

describe("SesProvider.parseWebhook (SNS)", () => {
  // SNS signs with RSA and serves the signing certificate at SigningCertURL. We
  // stand in a generated RSA public key (PEM) as the "certificate" — node's
  // verify() accepts a public key there — and sign fixtures exactly as SNS does.
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const certPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const CERT_URL = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem";

  function buildEnvelope(sesNotification: unknown) {
    const envelope: Record<string, string> = {
      Type: "Notification",
      MessageId: "sns-1",
      TopicArn: "arn:aws:sns:us-east-1:111122223333:ses-events",
      Message: JSON.stringify(sesNotification),
      Timestamp: "2026-01-01T00:00:00.000Z",
      SignatureVersion: "1",
      SigningCertURL: CERT_URL,
    };
    // Canonical string-to-sign for a Notification (sorted keys, no Subject here).
    const keys = ["Message", "MessageId", "Timestamp", "TopicArn", "Type"] as const;
    let stringToSign = "";
    for (const k of keys) stringToSign += `${k}\n${envelope[k]}\n`;
    envelope.Signature = createSign("RSA-SHA1").update(stringToSign, "utf8").sign(privateKey, "base64");
    return envelope;
  }

  it("verifies the SNS signature and normalizes a Bounce", async () => {
    const mock = new MockFetch([{ url: CERT_URL, response: { text: certPem } }]);
    const ses = new SesProvider(mockContext(mock, CREDS));
    const envelope = buildEnvelope({
      notificationType: "Bounce",
      mail: { messageId: "ses-msg-1", destination: ["ada@example.com"] },
      bounce: {
        bounceType: "Permanent",
        bouncedRecipients: [{ emailAddress: "ada@example.com", diagnosticCode: "550 no such user" }],
      },
    });
    const events = await ses.parseWebhook({ body: JSON.stringify(envelope), headers: {} });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("bounced");
    expect(events[0]!.recipient).toBe("ada@example.com");
    expect(events[0]!.bounce).toEqual({ type: "hard", reason: "550 no such user" });
    expect(events[0]!.messageId).toBe("ses-msg-1");
  });

  it("rejects a tampered SNS message", async () => {
    const mock = new MockFetch([{ url: CERT_URL, response: { text: certPem } }]);
    const ses = new SesProvider(mockContext(mock, CREDS));
    const envelope = buildEnvelope({ notificationType: "Delivery", mail: { messageId: "m" } });
    envelope.Message = JSON.stringify({ notificationType: "Complaint", mail: { messageId: "m" } }); // tamper after signing
    await expect(
      ses.parseWebhook({ body: JSON.stringify(envelope), headers: {} }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});
