import { describe, expect, it } from "vitest";
import { LoopsProvider } from "../../src/providers/loops.js";
import { ElasticEmailProvider } from "../../src/providers/elasticemail.js";
import { Smtp2GoProvider } from "../../src/providers/smtp2go.js";
import { PinpointProvider } from "../../src/providers/pinpoint.js";
import { ZeptoMailProvider } from "../../src/providers/zeptomail.js";
import { SmtpProvider } from "../../src/providers/smtp.js";
import { SendError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

describe("LoopsProvider", () => {
  it("sends a transactional template with dataVariables", async () => {
    const mock = new MockFetch([{ url: "/v1/transactional", response: { json: { success: true, id: "lp-1" } } }]);
    const loops = new LoopsProvider(mockContext(mock, { apiKey: "loops-key" }));
    const r = await loops.send({
      to: "ada@example.com",
      variables: { name: "Ada" },
      providerOptions: { transactionalId: "clx123" },
    });
    expect(mock.last.headers["authorization"]).toBe("Bearer loops-key");
    const body = mock.last.body as Record<string, any>;
    expect(body.transactionalId).toBe("clx123");
    expect(body.email).toBe("ada@example.com");
    expect(body.dataVariables).toEqual({ name: "Ada" });
    expect(r.id).toBe("lp-1");
  });

  it("throws without a transactionalId (no arbitrary-body send)", async () => {
    const loops = new LoopsProvider(mockContext(new MockFetch([]), { apiKey: "k" }));
    await expect(loops.send({ to: "ada@example.com", subject: "Hi", html: "<p>x</p>" })).rejects.toBeInstanceOf(
      SendError,
    );
  });
});

describe("ElasticEmailProvider", () => {
  it("sends v4 with Recipients + Content.Body parts and the api-key header", async () => {
    const mock = new MockFetch([{ url: "/v4/emails", response: { json: { MessageID: "ee-1", TransactionID: "t-1" } } }]);
    const ee = new ElasticEmailProvider(mockContext(mock, { apiKey: "ee-key" }));
    const r = await ee.send({ to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" });
    expect(mock.last.headers["x-elasticemail-apikey"]).toBe("ee-key");
    const body = mock.last.body as Record<string, any>;
    expect(body.Recipients).toEqual([{ Email: "ada@example.com" }]);
    expect(body.Content.Body).toEqual([
      { ContentType: "HTML", Content: "<p>Hi</p>", Charset: "utf-8" },
      { ContentType: "PlainText", Content: "Hi", Charset: "utf-8" },
    ]);
    expect(r.id).toBe("ee-1");
  });
});

describe("Smtp2GoProvider", () => {
  it("sends with api_key in the body and maps html/text field names", async () => {
    const mock = new MockFetch([{ url: "/v3/email/send", response: { json: { data: { email_id: "s2g-1", succeeded: 1, failed: 0 } } } }]);
    const s = new Smtp2GoProvider(mockContext(mock, { apiKey: "api-XYZ" }));
    const r = await s.send({ to: "ada@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" });
    const body = mock.last.body as Record<string, any>;
    expect(body.api_key).toBe("api-XYZ");
    expect(body.html_body).toBe("<p>Hi</p>");
    expect(body.text_body).toBe("Hi");
    expect(body.to).toEqual(["ada@example.com"]);
    expect(r.id).toBe("s2g-1");
  });
});

describe("PinpointProvider", () => {
  it("signs with SigV4 (mobiletargeting) and posts SendMessages", async () => {
    const mock = new MockFetch([
      {
        url: "/messages",
        response: { json: { MessageResponse: { Result: { "ada@example.com": { MessageId: "pp-1", DeliveryStatus: "SUCCESSFUL" } } } } },
      },
    ]);
    const pp = new PinpointProvider(
      mockContext(mock, { accessKeyId: "AKIA1", secretAccessKey: "sec", region: "us-east-1", applicationId: "app123" }),
    );
    const r = await pp.send({ to: "ada@example.com", from: "hello@acme.com", subject: "Hi", html: "<p>Hi</p>" });
    expect(mock.last.url).toBe("https://pinpoint.us-east-1.amazonaws.com/v1/apps/app123/messages");
    expect(mock.last.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA1\/\d{8}\/us-east-1\/mobiletargeting\/aws4_request/);
    const body = mock.last.body as Record<string, any>;
    expect(body.MessageConfiguration.EmailMessage.FromAddress).toBe("hello@acme.com");
    expect(body.Addresses["ada@example.com"]).toEqual({ ChannelType: "EMAIL" });
    expect(r.id).toBe("pp-1");
  });
});

describe("ZeptoMailProvider", () => {
  it("sends with the Zoho-enczapikey auth and nested recipient shape", async () => {
    const mock = new MockFetch([{ url: "/v1.1/email", response: { json: { request_id: "zm-1", message: "OK" } } }]);
    const zm = new ZeptoMailProvider(mockContext(mock, { token: "abc123" }));
    const r = await zm.send({ to: { email: "ada@example.com", name: "Ada" }, subject: "Hi", html: "<p>Hi</p>" });
    expect(mock.last.headers["authorization"]).toBe("Zoho-enczapikey abc123");
    const body = mock.last.body as Record<string, any>;
    expect(body.from).toEqual({ address: "hello@acme.com", name: "Acme" });
    expect(body.to).toEqual([{ email_address: { address: "ada@example.com", name: "Ada" } }]);
    expect(body.htmlbody).toBe("<p>Hi</p>");
    expect(r.id).toBe("zm-1");
  });

  it("does not double-prefix a token that already includes Zoho-enczapikey", async () => {
    const mock = new MockFetch([{ url: "/v1.1/email", response: { json: { request_id: "zm-2" } } }]);
    const zm = new ZeptoMailProvider(mockContext(mock, { token: "Zoho-enczapikey abc123" }));
    await zm.send({ to: "ada@example.com", subject: "Hi", text: "Hi" });
    expect(mock.last.headers["authorization"]).toBe("Zoho-enczapikey abc123");
  });
});

describe("SmtpProvider (nodemailer, injected transport)", () => {
  it("maps a message onto nodemailer's sendMail and normalizes the result", async () => {
    const calls: any[] = [];
    const transport = {
      async sendMail(mail: any) {
        calls.push(mail);
        return { messageId: "<smtp-1@acme>", accepted: ["ada@example.com"], rejected: [] };
      },
    };
    const smtp = new SmtpProvider(mockContext(new MockFetch([]), { transport }));
    const r = await smtp.send({
      to: "ada@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      cc: "cc@example.com",
      attachments: [{ filename: "a.txt", content: Buffer.from("hi") }],
    });
    expect(calls[0].from).toBe("Acme <hello@acme.com>");
    expect(calls[0].to).toEqual(["ada@example.com"]);
    expect(calls[0].cc).toEqual(["cc@example.com"]);
    expect(calls[0].attachments[0].filename).toBe("a.txt");
    expect(r.id).toBe("<smtp-1@acme>");
    expect(r.status).toBe("sent");
    expect(r.accepted).toEqual(["ada@example.com"]);
  });

  it("caches the transport across sends (created once)", async () => {
    const transport = {
      async sendMail() {
        return { messageId: "id", accepted: [], rejected: [] };
      },
    };
    const smtp = new SmtpProvider(mockContext(new MockFetch([]), { transport }));
    const t1 = await smtp.native();
    const t2 = await smtp.native();
    expect(t1).toBe(t2); // same resolved transport instance reused
  });
});

