import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AfterpayProvider } from "../../src/providers/afterpay.js";
import { MercadoPagoProvider } from "../../src/providers/mercadopago.js";
import { PayUProvider } from "../../src/providers/payu.js";
import { money } from "../../src/core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

// ─── Afterpay (Basic auth, decimal amounts, checkout→capture) ────────────────
describe("AfterpayProvider", () => {
  const creds = { merchantId: "merch_1", secretKey: "secret_1" };

  it("creates a checkout with a decimal amount and Basic auth, returning the redirect", async () => {
    const mock = new MockFetch([
      { url: "/v2/checkouts", method: "POST", response: { json: { token: "tok_1", redirectCheckoutUrl: "https://portal.sandbox.afterpay.com/tok_1", expires: "2026-01-01T01:00:00Z" } } },
    ]);
    const ap = new AfterpayProvider(mockContext(mock, creds));
    const result = await ap.charge({ amount: money(5000, "USD"), customer: { email: "a@b.com" }, returnUrl: "https://shop/return" });

    expect(mock.last.headers.authorization).toBe(`Basic ${Buffer.from("merch_1:secret_1").toString("base64")}`);
    const body = mock.last.body as { amount: { amount: string; currency: string }; merchant: { redirectConfirmUrl: string } };
    expect(body.amount).toEqual({ amount: "50.00", currency: "USD" }); // decimal string
    expect(body.merchant.redirectConfirmUrl).toBe("https://shop/return");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://portal.sandbox.afterpay.com/tok_1");
    expect(result.id).toBe("tok_1");
  });

  it("captures an approved checkout when given an orderToken", async () => {
    const mock = new MockFetch([
      { url: "/v2/payments/capture", method: "POST", response: { json: { id: "pay_1", token: "tok_1", status: "APPROVED", totalAmount: { amount: "50.00", currency: "USD" } } } },
    ]);
    const ap = new AfterpayProvider(mockContext(mock, creds));
    const result = await ap.charge({ amount: money(5000, "USD"), providerOptions: { orderToken: "tok_1" } });
    expect(mock.last.url).toContain("/v2/payments/capture");
    expect((mock.last.body as { token: string }).token).toBe("tok_1");
    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 5000, currency: "USD" });
  });

  it("refunds with a decimal amount", async () => {
    const mock = new MockFetch([
      { url: "/v2/payments/pay_1/refund", method: "POST", response: { json: { refundId: 987, refundedAt: "2026-01-01T00:00:00Z" } } },
    ]);
    const ap = new AfterpayProvider(mockContext(mock, creds));
    const result = await ap.refund({ chargeId: "pay_1", amount: money(2500, "USD") });
    expect((mock.last.body as { amount: { amount: string } }).amount.amount).toBe("25.00");
    expect(result.id).toBe("987");
    expect(result.status).toBe("succeeded");
  });

  it("has no signed webhook (honest capability + throw)", async () => {
    const ap = new AfterpayProvider(mockContext(new MockFetch([]), creds));
    expect(ap.capabilities.webhooks).toBe(false);
    await expect(
      (async () => ap.parseWebhook({ body: "{}", headers: {} }))(),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});

// ─── Mercado Pago (Bearer, Checkout Pro preference, x-signature webhook) ─────
describe("MercadoPagoProvider", () => {
  const creds = { accessToken: "TEST-token", webhookSecret: "mp_wh_secret" };

  it("creates a preference and returns the sandbox init_point in test mode", async () => {
    const mock = new MockFetch([
      { url: "/checkout/preferences", method: "POST", response: { json: { id: "pref_1", init_point: "https://mp/checkout/pref_1", sandbox_init_point: "https://sandbox.mp/checkout/pref_1" } } },
    ]);
    const mp = new MercadoPagoProvider(mockContext(mock, creds));
    const result = await mp.charge({ amount: money(10050, "BRL"), description: "Plan", customer: { email: "a@b.com" } });

    expect(mock.last.headers.authorization).toBe("Bearer TEST-token");
    const body = mock.last.body as { items: Array<{ unit_price: number; currency_id: string }> };
    expect(body.items[0]!.unit_price).toBe(100.5); // decimal major units
    expect(body.items[0]!.currency_id).toBe("BRL");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://sandbox.mp/checkout/pref_1"); // test → sandbox link
  });

  it("verifies the x-signature manifest and fetches the payment outcome", async () => {
    const mock = new MockFetch([
      { url: "/v1/payments/123456", method: "GET", response: { json: { id: 123456, status: "approved", transaction_amount: 100.5, currency_id: "BRL" } } },
    ]);
    const mp = new MercadoPagoProvider(mockContext(mock, creds));
    const body = JSON.stringify({ id: 987, type: "payment", data: { id: "123456" } });
    const ts = "1700000000";
    const manifest = `id:123456;request-id:req-1;ts:${ts};`;
    const v1 = createHmac("sha256", creds.webhookSecret).update(manifest).digest("hex");
    const event = await mp.parseWebhook({ body, headers: { "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": "req-1" } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("123456");
    expect(event.amount).toEqual({ amount: 10050, currency: "BRL" });
  });

  it("rejects a forged x-signature", async () => {
    const mp = new MercadoPagoProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ type: "payment", data: { id: "123456" } });
    await expect(
      mp.parseWebhook({ body, headers: { "x-signature": "ts=1700000000,v1=deadbeef", "x-request-id": "req-1" } }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("creates a preapproval subscription from an inline plan", async () => {
    const mock = new MockFetch([
      { url: "/preapproval", method: "POST", response: { json: { id: "pre_1", status: "pending", init_point: "https://mp/subscribe/pre_1" } } },
    ]);
    const mp = new MercadoPagoProvider(mockContext(mock, creds));
    const result = await mp.createSubscription({
      customer: { email: "a@b.com" },
      plan: { amount: money(50000, "BRL"), interval: "month" },
    });
    const body = mock.last.body as { auto_recurring: { frequency: number; frequency_type: string; transaction_amount: number } };
    expect(body.auto_recurring).toMatchObject({ frequency: 1, frequency_type: "months", transaction_amount: 500 });
    expect(result.redirectUrl).toBe("https://mp/subscribe/pre_1");
    expect(result.status).toBe("incomplete");
  });
});

// ─── PayU (OAuth2, 302+JSON order, OpenPayU-Signature MD5 webhook) ───────────
describe("PayUProvider", () => {
  const creds = { posId: "300746", clientSecret: "cs_1", secondKey: "second_key_1" };

  it("authenticates via OAuth then creates an order (minor-unit string amount)", async () => {
    const mock = new MockFetch([
      { url: "/pl/standard/user/oauth/authorize", method: "POST", response: { json: { access_token: "AT_1", expires_in: 3600 } } },
      { url: "/api/v2_1/orders", method: "POST", response: { json: { status: { statusCode: "SUCCESS" }, redirectUri: "https://secure.snd.payu.com/pay/AT", orderId: "ORDER_1", extOrderId: "order-1" } } },
    ]);
    const payu = new PayUProvider(mockContext(mock, creds));
    const result = await payu.charge({ amount: money(1000, "PLN"), reference: "order-1", description: "Test", returnUrl: "https://shop/return" });

    // OAuth first, then the order with a Bearer token.
    expect(mock.requests[0]!.url).toContain("/oauth/authorize");
    const orderReq = mock.requests[1]!;
    expect(orderReq.headers.authorization).toBe("Bearer AT_1");
    const body = orderReq.body as { totalAmount: string; currencyCode: string; merchantPosId: string };
    expect(body.totalAmount).toBe("1000"); // minor units as a string — no conversion
    expect(body.currencyCode).toBe("PLN");
    expect(body.merchantPosId).toBe("300746");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://secure.snd.payu.com/pay/AT");
    expect(result.id).toBe("ORDER_1");
  });

  it("verifies the OpenPayU-Signature (MD5 of body + secondKey)", async () => {
    const payu = new PayUProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ order: { orderId: "ORDER_1", extOrderId: "order-1", status: "COMPLETED", currencyCode: "PLN", totalAmount: "1000" } });
    const sig = createHash("md5").update(body + creds.secondKey).digest("hex");
    const event = await payu.parseWebhook({ body, headers: { "openpayu-signature": `signature=${sig};algorithm=MD5` } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("order-1");
    expect(event.amount).toEqual({ amount: 1000, currency: "PLN" });
  });

  it("rejects a forged OpenPayU-Signature", async () => {
    const payu = new PayUProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ order: { orderId: "ORDER_1", status: "COMPLETED" } });
    await expect(
      (async () => payu.parseWebhook({ body, headers: { "openpayu-signature": "signature=deadbeef;algorithm=MD5" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});
