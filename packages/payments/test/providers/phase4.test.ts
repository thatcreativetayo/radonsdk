import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PaystackProvider } from "../../src/providers/paystack.js";
import { FlutterwaveProvider } from "../../src/providers/flutterwave.js";
import { KorapayProvider } from "../../src/providers/korapay.js";
import { FincraProvider } from "../../src/providers/fincra.js";
import { OpayProvider } from "../../src/providers/opay.js";
import { hmac } from "../../src/core/signature.js";
import { money } from "../../src/core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

// ─── Paystack (minor units, SHA512-hex webhook) ──────────────────────────────
describe("PaystackProvider", () => {
  const creds = { secretKey: "sk_test_x" };

  it("initializes a transaction in kobo and returns the redirect", async () => {
    const mock = new MockFetch([
      {
        url: "/transaction/initialize",
        method: "POST",
        response: { json: { status: true, message: "ok", data: { authorization_url: "https://paystack/pay/abc", access_code: "ac_1", reference: "ref_1" } } },
      },
    ]);
    const ps = new PaystackProvider(mockContext(mock, creds));
    const result = await ps.charge({ amount: money(150000, "NGN"), customer: { email: "a@b.com" } });
    expect(mock.last.headers.authorization).toBe("Bearer sk_test_x");
    const body = mock.last.body as { amount: number; currency: string; email: string };
    expect(body.amount).toBe(150000); // kobo — minor units, no conversion
    expect(body.currency).toBe("NGN");
    expect(body.email).toBe("a@b.com");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://paystack/pay/abc");
    expect(result.id).toBe("ref_1");
  });

  it("requires a customer email", async () => {
    const ps = new PaystackProvider(mockContext(new MockFetch([]), creds));
    await expect(ps.charge({ amount: money(1000, "NGN") })).rejects.toThrow(/email/);
  });

  it("verifies the x-paystack-signature (HMAC-SHA512 hex)", async () => {
    const ps = new PaystackProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ event: "charge.success", data: { id: 55, reference: "ref_1", amount: 150000, currency: "NGN" } });
    const sig = hmac("sha512", creds.secretKey, body);
    const event = await ps.parseWebhook({ body, headers: { "x-paystack-signature": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("ref_1");
    expect(event.amount).toEqual({ amount: 150000, currency: "NGN" });
  });

  it("rejects a forged Paystack signature", async () => {
    const ps = new PaystackProvider(mockContext(new MockFetch([]), creds));
    await expect(
      (async () => ps.parseWebhook({ body: "{}", headers: { "x-paystack-signature": "deadbeef" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});

// ─── Flutterwave (major units, verif-hash equality) ──────────────────────────
describe("FlutterwaveProvider", () => {
  const creds = { secretKey: "FLWSECK_TEST", secretHash: "my-secret-hash" };

  it("creates a Standard payment in major units and returns the hosted link", async () => {
    const mock = new MockFetch([
      { url: "/payments", method: "POST", response: { json: { status: "success", message: "ok", data: { link: "https://flutterwave/pay/xyz" } } } },
    ]);
    const flw = new FlutterwaveProvider(mockContext(mock, creds));
    const result = await flw.charge({ amount: money(150000, "NGN"), customer: { email: "a@b.com" }, reference: "tx-1" });
    const body = mock.last.body as { amount: string; currency: string; tx_ref: string };
    expect(body.amount).toBe("1500.00"); // major units
    expect(body.currency).toBe("NGN");
    expect(body.tx_ref).toBe("tx-1");
    expect(result.redirectUrl).toBe("https://flutterwave/pay/xyz");
  });

  it("verifies the verif-hash header (equality, not HMAC)", async () => {
    const flw = new FlutterwaveProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ event: "charge.completed", data: { id: 99, tx_ref: "tx-1", status: "successful", amount: 1500, currency: "NGN" } });
    const event = await flw.parseWebhook({ body, headers: { "verif-hash": "my-secret-hash" } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("tx-1");
    expect(event.amount).toEqual({ amount: 150000, currency: "NGN" }); // back to minor units
  });

  it("rejects a wrong verif-hash", async () => {
    const flw = new FlutterwaveProvider(mockContext(new MockFetch([]), creds));
    await expect(
      (async () => flw.parseWebhook({ body: "{}", headers: { "verif-hash": "wrong" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});

// ─── Korapay (major units, HMAC-SHA256 over `data` only) ─────────────────────
describe("KorapayProvider", () => {
  const creds = { secretKey: "sk_test_kora" };

  it("initializes a hosted charge in major units", async () => {
    const mock = new MockFetch([
      { url: "/charges/initialize", method: "POST", response: { json: { status: true, message: "ok", data: { checkout_url: "https://korapay/checkout/1", reference: "kref_1" } } } },
    ]);
    const kora = new KorapayProvider(mockContext(mock, creds));
    const result = await kora.charge({ amount: money(150000, "NGN"), customer: { email: "a@b.com" } });
    const body = mock.last.body as { amount: number; currency: string };
    expect(body.amount).toBe(1500); // major units, numeric
    expect(result.redirectUrl).toBe("https://korapay/checkout/1");
    expect(result.id).toBe("kref_1");
  });

  it("verifies the x-korapay-signature over the JSON-encoded `data` only", async () => {
    const kora = new KorapayProvider(mockContext(new MockFetch([]), creds));
    const data = { reference: "kref_1", status: "success", amount: 1500, currency: "NGN" };
    const body = JSON.stringify({ event: "charge.success", data });
    // Korapay's distinctive scheme: HMAC over JSON.stringify(data), not the whole body.
    const sig = hmac("sha256", creds.secretKey, JSON.stringify(data));
    const event = await kora.parseWebhook({ body, headers: { "x-korapay-signature": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("kref_1");
  });

  it("rejects a signature computed over the whole body (wrong scheme)", async () => {
    const kora = new KorapayProvider(mockContext(new MockFetch([]), creds));
    const data = { reference: "kref_1", status: "success" };
    const body = JSON.stringify({ event: "charge.success", data });
    const wrong = hmac("sha256", creds.secretKey, body); // over whole body — must fail
    await expect(
      (async () => kora.parseWebhook({ body, headers: { "x-korapay-signature": wrong } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("declares refund unsupported and throws a typed error", async () => {
    const kora = new KorapayProvider(mockContext(new MockFetch([]), creds));
    expect(kora.capabilities.refund).toBe(false);
    await expect(kora.refund({ chargeId: "kref_1" })).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});

// ─── Fincra (major units, businessId header, SHA512-hex webhook) ─────────────
describe("FincraProvider", () => {
  const creds = { secretKey: "sk_fincra", businessId: "biz_1", webhookSecret: "wh_fincra" };

  it("creates a checkout with the business-id header in major units", async () => {
    const mock = new MockFetch([
      { url: "/checkout/payments", method: "POST", response: { json: { success: true, data: { checkoutUrl: "https://fincra/checkout/1", reference: "fref_1" } } } },
    ]);
    const fincra = new FincraProvider(mockContext(mock, creds));
    const result = await fincra.charge({ amount: money(150000, "NGN"), customer: { email: "a@b.com" } });
    expect(mock.last.headers["x-business-id"]).toBe("biz_1");
    const body = mock.last.body as { amount: number; currency: string };
    expect(body.amount).toBe(1500);
    expect(result.redirectUrl).toBe("https://fincra/checkout/1");
  });

  it("verifies the x-fincra-signature (HMAC-SHA512 hex over raw body)", async () => {
    const fincra = new FincraProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ event: "payment.successful", eventId: "ev_1", data: { reference: "fref_1", status: "success", amount: 1500, currency: "NGN" } });
    const sig = hmac("sha512", creds.webhookSecret, body);
    const event = await fincra.parseWebhook({ body, headers: { "x-fincra-signature": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("fref_1");
  });

  it("declares refund unsupported and throws a typed error", async () => {
    const fincra = new FincraProvider(mockContext(new MockFetch([]), creds));
    expect(fincra.capabilities.refund).toBe(false);
    await expect(fincra.refund({ chargeId: "fref_1" })).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});

// ─── OPay (dual auth: public-key create, signed status/refund, SHA3-512 cb) ──
describe("OpayProvider", () => {
  const creds = { publicKey: "OPAYPUB-x", secretKey: "OPAYPRV-x", merchantId: "256612345678901" };

  it("creates a cashier payment with public-key auth and minor-unit amount", async () => {
    const mock = new MockFetch([
      {
        url: "/api/v1/international/payment/create",
        method: "POST",
        response: { json: { code: "00000", message: "SUCCESSFUL", data: { reference: "oref_1", orderNo: "ord_1", cashierUrl: "https://opay/cashier/1", status: "INITIAL" } } },
      },
    ]);
    const opay = new OpayProvider(mockContext(mock, creds));
    const result = await opay.charge({ amount: money(150000, "NGN"), reference: "oref_1", customer: { email: "a@b.com" } });
    // Create Payment uses the PUBLIC key as a bearer token (no signing).
    expect(mock.last.headers.authorization).toBe("Bearer OPAYPUB-x");
    expect(mock.last.headers.merchantid).toBe("256612345678901");
    const body = mock.last.body as { amount: { total: number; currency: string }; country: string };
    expect(body.amount.total).toBe(150000); // minor units (kobo)
    expect(body.amount.currency).toBe("NGN");
    expect(body.country).toBe("NG");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://opay/cashier/1");
  });

  it("signs the status query with an HMAC-SHA512 of the exact request body", async () => {
    const mock = new MockFetch([
      {
        url: "/api/v1/international/payment/status",
        method: "POST",
        response: { json: { code: "00000", data: { reference: "oref_1", status: "SUCCESS", amount: { total: 150000, currency: "NGN" } } } },
      },
    ]);
    const opay = new OpayProvider(mockContext(mock, creds));
    const result = await opay.retrieveCharge("oref_1");
    // The signature must cover the bytes actually sent (signed === sent).
    const expectedSig = hmac("sha512", creds.secretKey, mock.last.rawBody!);
    expect(mock.last.headers.authorization).toBe(`Bearer ${expectedSig}`);
    expect(mock.last.headers.merchantid).toBe("256612345678901");
    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 150000, currency: "NGN" });
  });

  it("refunds via the signed endpoint", async () => {
    const mock = new MockFetch([
      { url: "/api/v1/international/cashier/refund", method: "POST", response: { json: { code: "00000", data: { refundId: "rf_1", status: "SUCCESS" } } } },
    ]);
    const opay = new OpayProvider(mockContext(mock, creds));
    const result = await opay.refund({ chargeId: "oref_1", amount: money(150000, "NGN") });
    const expectedSig = hmac("sha512", creds.secretKey, mock.last.rawBody!);
    expect(mock.last.headers.authorization).toBe(`Bearer ${expectedSig}`);
    expect(result.status).toBe("succeeded");
    expect(result.id).toBe("rf_1");
  });

  it("verifies the callback with HMAC-SHA3-512 over the fixed sign-content string", async () => {
    const opay = new OpayProvider(mockContext(new MockFetch([]), creds));
    const payload = {
      amount: "150000",
      currency: "NGN",
      reference: "oref_1",
      refunded: false,
      status: "SUCCESS",
      timestamp: "2026-01-01T00:00:00Z",
      token: "220211234567890",
      transactionId: "txn_1",
    };
    const signContent =
      `{Amount:"${payload.amount}",Currency:"${payload.currency}",Reference:"${payload.reference}",` +
      `Refunded:${payload.refunded ? "t" : "f"},Status:"${payload.status}",Timestamp:"${payload.timestamp}",` +
      `Token:"${payload.token}",TransactionID:"${payload.transactionId}"}`;
    const sha512 = createHmac("sha3-512", creds.secretKey).update(signContent).digest("hex");
    const body = JSON.stringify({ payload, sha512, type: "transaction-status" });
    const event = await opay.parseWebhook({ body, headers: {} });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("oref_1");
    expect(event.amount).toEqual({ amount: 150000, currency: "NGN" });
  });

  it("rejects a forged callback signature", async () => {
    const opay = new OpayProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ payload: { reference: "oref_1", status: "SUCCESS" }, sha512: "deadbeef" });
    await expect(
      (async () => opay.parseWebhook({ body, headers: {} }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});
