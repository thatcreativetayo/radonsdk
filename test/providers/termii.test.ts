import { describe, expect, it } from "vitest";
import { TermiiProvider } from "../../src/providers/termii.js";
import { SendError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { apiKey: "termii_key_123", emailConfigurationId: "cfg-uuid-1" };

describe("TermiiProvider.send — template", () => {
  it("posts to /api/templates/send-email with the Termii-shaped body", async () => {
    const mock = new MockFetch([
      {
        url: "/api/templates/send-email",
        method: "POST",
        response: { json: { code: "ok", message_id: "tmi-1", message: "Successfully Sent" } },
      },
    ]);
    const termii = new TermiiProvider(mockContext(mock, CREDS));

    const result = await termii.send({
      to: "ada@example.com",
      subject: "Your balance",
      variables: { name: "Ada", balance: "5000" },
      providerOptions: { templateId: "tmpl-uuid-9" },
    });

    expect(mock.last.url).toBe("https://api.ng.termii.com/api/templates/send-email");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["api_key"]).toBe("termii_key_123");
    expect(body["email"]).toBe("ada@example.com");
    expect(body["email_configuration_id"]).toBe("cfg-uuid-1");
    expect(body["template_id"]).toBe("tmpl-uuid-9");
    expect(body["subject"]).toBe("Your balance");
    expect(body["variables"]).toEqual({ name: "Ada", balance: "5000" });

    expect(result.provider).toBe("termii");
    expect(result.id).toBe("tmi-1");
    expect(result.status).toBe("queued");
    expect(result.accepted).toEqual(["ada@example.com"]);
  });
});

describe("TermiiProvider.send — OTP code", () => {
  it("posts to /api/email/otp/send when a code is supplied", async () => {
    const mock = new MockFetch([
      { url: "/api/email/otp/send", method: "POST", response: { json: { code: "ok", message_id: "otp-1" } } },
    ]);
    const termii = new TermiiProvider(mockContext(mock, CREDS));
    const result = await termii.send({
      to: { email: "ada@example.com" },
      subject: "Your code",
      providerOptions: { code: "123456" },
    });
    expect(mock.last.url).toBe("https://api.ng.termii.com/api/email/otp/send");
    const body = mock.last.body as Record<string, unknown>;
    expect(body["email_address"]).toBe("ada@example.com");
    expect(body["code"]).toBe("123456");
    expect(body["email_configuration_id"]).toBe("cfg-uuid-1");
    expect(result.id).toBe("otp-1");
  });
});

describe("TermiiProvider — honest failure modes (no silent stub)", () => {
  it("throws a clear SendError when neither a template nor a code is provided", async () => {
    const termii = new TermiiProvider(mockContext(new MockFetch([]), CREDS));
    await expect(
      termii.send({ to: "ada@example.com", subject: "Hi", html: "<p>arbitrary body</p>" }),
    ).rejects.toBeInstanceOf(SendError);
  });

  it("throws when no email_configuration_id is configured", async () => {
    const termii = new TermiiProvider(mockContext(new MockFetch([]), { apiKey: "k" }));
    await expect(
      termii.send({ to: "ada@example.com", subject: "Hi", providerOptions: { templateId: "t" } }),
    ).rejects.toBeInstanceOf(SendError);
  });

  it("throws when more than one recipient is given", async () => {
    const termii = new TermiiProvider(mockContext(new MockFetch([]), CREDS));
    await expect(
      termii.send({ to: ["a@example.com", "b@example.com"], subject: "Hi", providerOptions: { code: "1" } }),
    ).rejects.toBeInstanceOf(SendError);
  });
});

describe("TermiiProvider capabilities", () => {
  it("declares an honest capability set for an African transactional provider", () => {
    const termii = new TermiiProvider(mockContext(new MockFetch([]), CREDS));
    expect(termii.capabilities.send).toBe(true);
    expect(termii.capabilities.templates).toBe(true);
    expect(termii.capabilities.attachments).toBe(false);
    expect(termii.capabilities.webhooks).toBe(false);
    expect(termii.capabilities.batch).toBe(false);
  });
});
