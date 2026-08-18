import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuthorizeNetProvider } from "../../src/providers/authorizenet.js";
import { GoCardlessProvider } from "../../src/providers/gocardless.js";
import { KlarnaProvider } from "../../src/providers/klarna.js";
import { SkrillProvider } from "../../src/providers/skrill.js";
import { hmac } from "../../src/core/signature.js";
import { money } from "../../src/core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

// ─── Authorize.Net ───────────────────────────────────────────────────────
describe("AuthorizeNetProvider", () => {
  const creds = { apiLoginId: "login", transactionKey: "txnkey", signatureKey: "ABCDEF0123456789" };

  it("charges with an opaqueData nonce and decimal amount", async () => {
    const mock = new MockFetch([
      {
        url: "/xml/v1/request.api",
        method: "POST",
        response: { json: { transactionResponse: { responseCode: "1", transId: "40012345" }, messages: { resultCode: "Ok" } } },
      },
    ]);
    const anet = new AuthorizeNetProvider(mockContext(mock, creds));
    const result = await anet.charge({ amount: money(1999, "USD"), paymentMethod: { type: "card", token: "nonce_x" } });
    const body = mock.last.body as { createTransactionRequest: { transactionRequest: { amount: string; payment: { opaqueData: { dataValue: string } } } } };
    expect(body.createTransactionRequest.transactionRequest.amount).toBe("19.99");
    expect(body.createTransactionRequest.transactionRequest.payment.opaqueData.dataValue).toBe("nonce_x");
    expect(result.status).toBe("succeeded");
    expect(result.id).toBe("40012345");
  });

  it("surfaces an API-level error envelope", async () => {
    const mock = new MockFetch([
      { url: "/xml/v1/request.api", response: { json: { messages: { resultCode: "Error", message: [{ code: "E00007", text: "Bad auth" }] } } } },
    ]);
    const anet = new AuthorizeNetProvider(mockContext(mock, creds));
    await expect(anet.charge({ amount: money(100, "USD"), paymentMethod: { type: "card", token: "n" } })).rejects.toMatchObject({
      provider: "authorizenet",
      providerCode: "E00007",
    });
  });

  it("verifies the X-ANET-Signature (HMAC-SHA512, hex-decoded key)", async () => {
    const anet = new AuthorizeNetProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ notificationId: "n1", eventType: "net.authorize.payment.authcapture.created", payload: { id: "40012345", amount: 19.99 } });
    const sig = createHmac("sha512", Buffer.from("ABCDEF0123456789", "hex")).update(body).digest("hex");
    const event = await anet.parseWebhook({ body, headers: { "x-anet-signature": `sha512=${sig.toUpperCase()}` } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("40012345");
  });
});

// ─── GoCardless ────────────────────────────────────────────────────────────
describe("GoCardlessProvider", () => {
  const creds = { accessToken: "tok", webhookSecret: "wh_secret" };

  it("collects against a mandate with minor units and version header", async () => {
    const mock = new MockFetch([
      { url: "/payments", method: "POST", response: { json: { payments: { id: "PM1", status: "pending_submission", amount: 1999, currency: "GBP" } } } },
    ]);
    const gc = new GoCardlessProvider(mockContext(mock, creds));
    const result = await gc.charge({ amount: money(1999, "GBP"), paymentMethod: { type: "bank_debit", token: "MD123" } });
    expect(mock.last.headers["gocardless-version"]).toBe("2015-07-06");
    const body = mock.last.body as { payments: { amount: number; links: { mandate: string } } };
    expect(body.payments.amount).toBe(1999);
    expect(body.payments.links.mandate).toBe("MD123");
    expect(result.status).toBe("pending"); // bank debit settles later
  });

  it("verifies the Webhook-Signature and maps events", async () => {
    const gc = new GoCardlessProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ events: [{ id: "EV1", resource_type: "payments", action: "confirmed", links: { payment: "PM1" } }] });
    const event = await gc.parseWebhook({ body, headers: { "webhook-signature": hmac("sha256", "wh_secret", body) } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("PM1");
  });

  it("rejects a bad signature", async () => {
    const gc = new GoCardlessProvider(mockContext(new MockFetch([]), creds));
    await expect(
      (async () => gc.parseWebhook({ body: "{}", headers: { "webhook-signature": "bad" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});

// ─── Klarna ─────────────────────────────────────────────────────────────────
describe("KlarnaProvider", () => {
  const creds = { username: "PK123", password: "shared-secret" };

  it("creates a payments session + HPP session and returns the redirect", async () => {
    const mock = new MockFetch([
      { url: "/payments/v1/sessions", method: "POST", response: { json: { session_id: "sess_1", client_token: "ct" } } },
      { url: "/hpp/v1/sessions", method: "POST", response: { json: { session_id: "hpp_1", redirect_url: "https://klarna/hpp/hpp_1" } } },
    ]);
    const klarna = new KlarnaProvider(mockContext(mock, creds));
    const result = await klarna.charge({ amount: money(5000, "EUR"), returnUrl: "https://app/return", description: "Sneakers" });

    const sessionBody = mock.requests[0]!.body as { order_amount: number; order_lines: Array<{ total_amount: number }> };
    expect(sessionBody.order_amount).toBe(5000);
    expect(sessionBody.order_lines[0]!.total_amount).toBe(5000); // synthesized single line
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://klarna/hpp/hpp_1");
  });

  it("has no signed webhook (honest capability + throw)", async () => {
    const klarna = new KlarnaProvider(mockContext(new MockFetch([]), creds));
    expect(klarna.capabilities.webhooks).toBe(false);
    await expect(
      (async () => klarna.parseWebhook({ body: "{}", headers: {} }))(),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});

// ─── Skrill ─────────────────────────────────────────────────────────────────
describe("SkrillProvider", () => {
  const creds = { merchantEmail: "merchant@shop.com", apiPassword: "apipass" };

  it("prepares a Quick Checkout session and returns the pay.skrill.com redirect", async () => {
    const mock = new MockFetch([
      { url: "pay.skrill.com", method: "POST", response: { text: "a1b2c3d4e5f6" } },
    ]);
    const skrill = new SkrillProvider(mockContext(mock, creds));
    const result = await skrill.charge({ amount: money(2500, "EUR"), returnUrl: "https://app/return", reference: "order-1" });
    const body = mock.last.body as Record<string, string>;
    expect(body["prepare_only"]).toBe("1");
    expect(body["amount"]).toBe("25.00");
    expect(body["pay_to_email"]).toBe("merchant@shop.com");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://pay.skrill.com?sid=a1b2c3d4e5f6");
  });

  it("verifies the md5sig status callback", async () => {
    const skrill = new SkrillProvider(mockContext(new MockFetch([]), creds));
    const secretDigest = createHash("md5").update("apipass").digest("hex").toUpperCase();
    const fields = { merchant_id: "123", transaction_id: "order-1", mb_amount: "25.00", mb_currency: "EUR", status: "2", mb_transaction_id: "999" };
    const md5sig = createHash("md5")
      .update(fields.merchant_id + fields.transaction_id + secretDigest + fields.mb_amount + fields.mb_currency + fields.status)
      .digest("hex")
      .toUpperCase();
    const body = new URLSearchParams({ ...fields, md5sig }).toString();
    const event = await skrill.parseWebhook({ body, headers: {} });
    expect(event.type).toBe("payment.succeeded");
    expect(event.amount).toEqual({ amount: 2500, currency: "EUR" });
  });

  it("rejects a forged md5sig", async () => {
    const skrill = new SkrillProvider(mockContext(new MockFetch([]), creds));
    const body = new URLSearchParams({ merchant_id: "123", transaction_id: "t", mb_amount: "1.00", mb_currency: "EUR", status: "2", md5sig: "DEADBEEF" }).toString();
    await expect((async () => skrill.parseWebhook({ body, headers: {} }))()).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});
