import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AdyenProvider } from "../../src/providers/adyen.js";
import { CheckoutProvider } from "../../src/providers/checkout.js";
import { SquareProvider } from "../../src/providers/square.js";
import { RazorpayProvider } from "../../src/providers/razorpay.js";
import { MollieProvider } from "../../src/providers/mollie.js";
import { BraintreeProvider } from "../../src/providers/braintree.js";
import { hmac } from "../../src/core/signature.js";
import { money } from "../../src/core/money.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

// ─── Adyen ────────────────────────────────────────────────────────────────
describe("AdyenProvider", () => {
  const creds = { apiKey: "AQ-key", merchantAccount: "RadonECOM", hmacKey: "DEADBEEF" };

  it("charges with integer minor units and X-API-Key auth", async () => {
    const mock = new MockFetch([
      { url: "/payments", method: "POST", response: { json: { pspReference: "PSP1", resultCode: "Authorised" } } },
    ]);
    const adyen = new AdyenProvider(mockContext(mock, creds));
    const result = await adyen.charge({
      amount: money(1999, "EUR"),
      paymentMethod: { type: "card", token: JSON.stringify({ type: "scheme" }) },
    });
    expect(mock.last.headers["x-api-key"]).toBe("AQ-key");
    const body = mock.last.body as { amount: { value: number; currency: string }; merchantAccount: string };
    expect(body.amount).toEqual({ value: 1999, currency: "EUR" });
    expect(body.merchantAccount).toBe("RadonECOM");
    expect(result.status).toBe("succeeded");
  });

  it("verifies the colon-joined HMAC signature", async () => {
    const adyen = new AdyenProvider(mockContext(new MockFetch([]), creds));
    const item = {
      pspReference: "PSP1",
      merchantAccountCode: "RadonECOM",
      merchantReference: "ref1",
      amount: { value: 1999, currency: "EUR" },
      eventCode: "AUTHORISATION",
      success: "true",
    };
    const signed = ["PSP1", "", "RadonECOM", "ref1", "1999", "EUR", "AUTHORISATION", "true"].join(":");
    const sig = createHmac("sha256", Buffer.from("DEADBEEF", "hex")).update(signed, "utf8").digest("base64");
    const body = JSON.stringify({
      notificationItems: [{ NotificationRequestItem: { ...item, additionalData: { hmacSignature: sig } } }],
    });
    const event = await adyen.parseWebhook({ body, headers: {} });
    expect(event.type).toBe("payment.succeeded");
    expect(event.amount).toEqual({ amount: 1999, currency: "EUR" });
  });

  it("rejects a bad Adyen signature", async () => {
    const adyen = new AdyenProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({
      notificationItems: [
        {
          NotificationRequestItem: {
            pspReference: "PSP1",
            eventCode: "AUTHORISATION",
            success: "true",
            additionalData: { hmacSignature: "bogus" },
          },
        },
      ],
    });
    await expect((async () => adyen.parseWebhook({ body, headers: {} }))()).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
  });
});

// ─── Checkout.com ───────────────────────────────────────────────────────────
describe("CheckoutProvider", () => {
  const creds = { secretKey: "sk_test_x", webhookSecret: "sig_key" };

  it("charges with a token source and Bearer auth", async () => {
    const mock = new MockFetch([
      { url: "/payments", method: "POST", response: { json: { id: "pay_1", status: "Authorized", amount: 1999, currency: "USD" } } },
    ]);
    const cko = new CheckoutProvider(mockContext(mock, creds));
    const result = await cko.charge({ amount: money(1999, "USD"), paymentMethod: { type: "card", token: "tok_1" } });
    expect(mock.last.headers["authorization"]).toBe("Bearer sk_test_x");
    const body = mock.last.body as { source: { type: string; token: string }; amount: number };
    expect(body.source).toEqual({ type: "token", token: "tok_1" });
    expect(body.amount).toBe(1999);
    expect(result.status).toBe("succeeded");
  });

  it("verifies the cko-signature HMAC", async () => {
    const cko = new CheckoutProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ id: "evt_1", type: "payment_approved", data: { id: "pay_1", amount: 1999, currency: "USD" } });
    const event = await cko.parseWebhook({ body, headers: { "cko-signature": hmac("sha256", "sig_key", body) } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("pay_1");
  });
});

// ─── Square ─────────────────────────────────────────────────────────────────
describe("SquareProvider", () => {
  const creds = { accessToken: "EAAA-tok", locationId: "L1", webhookSecret: "wh_key", notificationUrl: "https://app/webhooks/square" };

  it("charges with amount_money and Square-Version header", async () => {
    const mock = new MockFetch([
      { url: "/v2/payments", method: "POST", response: { json: { payment: { id: "sqp_1", status: "COMPLETED", amount_money: { amount: 1999, currency: "USD" } } } } },
    ]);
    const sq = new SquareProvider(mockContext(mock, creds));
    const result = await sq.charge({ amount: money(1999, "USD"), paymentMethod: { type: "card", token: "cnon:card-nonce" } });
    expect(mock.last.headers["authorization"]).toBe("Bearer EAAA-tok");
    expect(mock.last.headers["square-version"]).toBeTruthy();
    const body = mock.last.body as { amount_money: { amount: number; currency: string }; source_id: string };
    expect(body.amount_money).toEqual({ amount: 1999, currency: "USD" });
    expect(body.source_id).toBe("cnon:card-nonce");
    expect(result.status).toBe("succeeded");
  });

  it("verifies signature over notificationUrl + body (base64)", async () => {
    const sq = new SquareProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ event_id: "evt_1", type: "payment.updated", data: { object: { payment: { id: "sqp_1", amount_money: { amount: 1999, currency: "USD" } } } } });
    const sig = hmac("sha256", "wh_key", "https://app/webhooks/square" + body, "base64");
    const event = await sq.parseWebhook({ body, headers: { "x-square-hmacsha256-signature": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("sqp_1");
  });
});

// ─── Razorpay ─────────────────────────────────────────────────────────────
describe("RazorpayProvider", () => {
  const creds = { keyId: "rzp_test_k", keySecret: "secret", webhookSecret: "wh_secret" };

  it("creates an order (requires_action) with paise amount + basic auth", async () => {
    const mock = new MockFetch([
      { url: "/orders", method: "POST", response: { json: { id: "order_1", amount: 50000, currency: "INR" } } },
    ]);
    const rzp = new RazorpayProvider(mockContext(mock, creds));
    const result = await rzp.charge({ amount: money(50000, "INR") });
    expect(mock.last.headers["authorization"]).toMatch(/^Basic /);
    const body = mock.last.body as { amount: number; currency: string };
    expect(body.amount).toBe(50000);
    expect(result.status).toBe("requires_action");
    expect(result.metadata["orderId"]).toBe("order_1");
  });

  it("verifies the x-razorpay-signature HMAC", async () => {
    const rzp = new RazorpayProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_1", amount: 50000, currency: "INR" } } } });
    const event = await rzp.parseWebhook({ body, headers: { "x-razorpay-signature": hmac("sha256", "wh_secret", body) } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.amount).toEqual({ amount: 50000, currency: "INR" });
  });
});

// ─── Mollie ─────────────────────────────────────────────────────────────────
describe("MollieProvider", () => {
  const creds = { apiKey: "test_x" };

  it("creates a redirect payment with a decimal value string", async () => {
    const mock = new MockFetch([
      {
        url: "/payments",
        method: "POST",
        response: { json: { id: "tr_1", status: "open", amount: { currency: "EUR", value: "19.99" }, _links: { checkout: { href: "https://mollie/checkout/tr_1" } } } },
      },
    ]);
    const mollie = new MollieProvider(mockContext(mock, creds));
    const result = await mollie.charge({ amount: money(1999, "EUR"), returnUrl: "https://app/return" });
    const body = mock.last.body as { amount: { currency: string; value: string } };
    expect(body.amount).toEqual({ currency: "EUR", value: "19.99" });
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://mollie/checkout/tr_1");
  });

  it("verifies a webhook by fetching the payment (no signature)", async () => {
    const mock = new MockFetch([
      { url: /\/payments\/tr_1$/, method: "GET", response: { json: { id: "tr_1", status: "paid", amount: { currency: "EUR", value: "19.99" } } } },
    ]);
    const mollie = new MollieProvider(mockContext(mock, creds));
    const event = await mollie.parseWebhook({ body: "id=tr_1", headers: {} });
    expect(event.type).toBe("payment.succeeded");
    expect(event.amount).toEqual({ amount: 1999, currency: "EUR" });
  });
});

// ─── Braintree ────────────────────────────────────────────────────────────
describe("BraintreeProvider", () => {
  const creds = { merchantId: "mid", publicKey: "pub_key", privateKey: "priv_key" };

  it("charges via GraphQL and maps SUBMITTED_FOR_SETTLEMENT to succeeded", async () => {
    const mock = new MockFetch([
      {
        url: "/graphql",
        method: "POST",
        response: { json: { data: { chargePaymentMethod: { transaction: { id: "txn_1", status: "SUBMITTED_FOR_SETTLEMENT", amount: { value: "19.99", currencyIsoCode: "USD" } } } } } },
      },
    ]);
    const bt = new BraintreeProvider(mockContext(mock, creds));
    const result = await bt.charge({ amount: money(1999, "USD"), paymentMethod: { type: "card", token: "nonce_1" } });
    const body = mock.last.body as { query: string; variables: { input: { transaction: { amount: string } } } };
    expect(body.variables.input.transaction.amount).toBe("19.99");
    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 1999, currency: "USD" });
  });

  it("verifies the bt_signature pair (SHA1-HMAC) and extracts the kind", async () => {
    const bt = new BraintreeProvider(mockContext(new MockFetch([]), creds));
    const xml = "<notification><kind>subscription_charged_successfully</kind><subject><subscription><id>sub_1</id></subscription></subject></notification>";
    const payload = Buffer.from(xml, "utf8").toString("base64");
    const hmacKey = createHash("sha1").update("priv_key").digest();
    const sig = createHmac("sha1", hmacKey).update(payload).digest("hex");
    const btSignature = `otherkey|deadbeef&pub_key|${sig}`;
    const form = new URLSearchParams({ bt_signature: btSignature, bt_payload: payload }).toString();
    const event = await bt.parseWebhook({ body: form, headers: {} });
    expect(event.type).toBe("invoice.paid");
    expect(event.objectId).toBe("sub_1");
  });

  it("rejects a bad Braintree signature", async () => {
    const bt = new BraintreeProvider(mockContext(new MockFetch([]), creds));
    const payload = Buffer.from("<notification><kind>x</kind></notification>").toString("base64");
    const form = new URLSearchParams({ bt_signature: `pub_key|bogus`, bt_payload: payload }).toString();
    await expect((async () => bt.parseWebhook({ body: form, headers: {} }))()).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
  });
});
