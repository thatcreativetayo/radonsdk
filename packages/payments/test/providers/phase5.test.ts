import { describe, expect, it } from "vitest";
import { CoinbaseCommerceProvider } from "../../src/providers/coinbase.js";
import { NowPaymentsProvider } from "../../src/providers/nowpayments.js";
import { OpenNodeProvider } from "../../src/providers/opennode.js";
import { hmac } from "../../src/core/signature.js";
import { money } from "../../src/core/money.js";
import { UnsupportedOperationError, WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

// ─── Coinbase Commerce ───────────────────────────────────────────────────────
describe("CoinbaseCommerceProvider", () => {
  const creds = { apiKey: "cc_api", webhookSecret: "cc_whsec" };

  it("creates a fixed-price charge and returns fiat + selected crypto amounts", async () => {
    const mock = new MockFetch([
      {
        url: "/charges",
        method: "POST",
        response: {
          json: {
            data: {
              id: "ch_1",
              code: "ABC123",
              hosted_url: "https://commerce.coinbase.com/charges/ABC123",
              pricing: {
                local: { amount: "100.00", currency: "USD" },
                bitcoin: { amount: "0.00210000", currency: "BTC" },
                ethereum: { amount: "0.03", currency: "ETH" },
              },
              addresses: { bitcoin: "bc1qexample", ethereum: "0xexample" },
              timeline: [{ status: "NEW" }],
            },
          },
        },
      },
    ]);
    const cb = new CoinbaseCommerceProvider(mockContext(mock, creds));
    const result = await cb.charge({
      amount: money(10000, "USD"),
      description: "Pro plan",
      paymentMethod: { type: "crypto", asset: "BTC" },
    });

    expect(mock.last.headers["x-cc-api-key"]).toBe("cc_api");
    expect(mock.last.headers["x-cc-version"]).toBe("2018-03-22");
    const body = mock.last.body as { pricing_type: string; local_price: { amount: string; currency: string } };
    expect(body.pricing_type).toBe("fixed_price");
    expect(body.local_price).toEqual({ amount: "100.00", currency: "USD" });

    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://commerce.coinbase.com/charges/ABC123");
    expect(result.amount).toEqual({ amount: 10000, currency: "USD" });
    // Requested asset (BTC) surfaces in the crypto block with its address.
    expect(result.crypto?.amount).toEqual({ amount: "0.00210000", asset: "BTC" });
    expect(result.crypto?.fiatEquivalent).toEqual({ amount: 10000, currency: "USD" });
    expect(result.crypto?.address).toBe("bc1qexample");
  });

  it("verifies X-CC-Webhook-Signature (HMAC-SHA256 hex over raw body)", async () => {
    const cb = new CoinbaseCommerceProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({
      event: { id: "ev_1", type: "charge:confirmed", created_at: "2026-01-01T00:00:00Z", data: { id: "ch_1", code: "ABC123", pricing: { local: { amount: "100.00", currency: "USD" } } } },
    });
    const sig = hmac("sha256", creds.webhookSecret, body);
    const event = await cb.parseWebhook({ body, headers: { "x-cc-webhook-signature": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("ABC123");
    expect(event.amount).toEqual({ amount: 10000, currency: "USD" });
  });

  it("rejects a forged Coinbase signature", async () => {
    const cb = new CoinbaseCommerceProvider(mockContext(new MockFetch([]), creds));
    await expect(
      (async () => cb.parseWebhook({ body: "{}", headers: { "x-cc-webhook-signature": "bad" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("declares refund unsupported (crypto is irreversible)", async () => {
    const cb = new CoinbaseCommerceProvider(mockContext(new MockFetch([]), creds));
    expect(cb.capabilities.refund).toBe(false);
    await expect(cb.refund({ chargeId: "ch_1" })).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});

// ─── NOWPayments ─────────────────────────────────────────────────────────────
describe("NowPaymentsProvider", () => {
  const creds = { apiKey: "np_api", ipnSecret: "np_ipn" };

  it("creates a direct payment when an asset is named, returning the crypto amount", async () => {
    const mock = new MockFetch([
      {
        url: "/payment",
        method: "POST",
        response: {
          json: {
            payment_id: 4557818421,
            payment_status: "waiting",
            pay_address: "0xpayaddress",
            price_amount: 100,
            price_currency: "usd",
            pay_amount: 0.0512,
            pay_currency: "eth",
            order_id: "order-1",
          },
        },
      },
    ]);
    const np = new NowPaymentsProvider(mockContext(mock, creds));
    const result = await np.charge({ amount: money(10000, "USD"), reference: "order-1", paymentMethod: { type: "crypto", asset: "ETH" } });

    expect(mock.last.headers["x-api-key"]).toBe("np_api");
    const body = mock.last.body as { price_amount: number; pay_currency: string };
    expect(body.price_amount).toBe(100);
    expect(body.pay_currency).toBe("eth");
    expect(result.status).toBe("requires_action");
    expect(result.crypto?.amount).toEqual({ amount: "0.0512", asset: "ETH" });
    expect(result.crypto?.address).toBe("0xpayaddress");
    expect(result.crypto?.fiatEquivalent).toEqual({ amount: 10000, currency: "USD" });
  });

  it("falls back to a hosted invoice when no asset is named", async () => {
    const mock = new MockFetch([
      { url: "/invoice", method: "POST", response: { json: { id: "inv_1", invoice_url: "https://nowpayments.io/invoice/inv_1", order_id: "order-2" } } },
    ]);
    const np = new NowPaymentsProvider(mockContext(mock, creds));
    const result = await np.charge({ amount: money(5000, "EUR"), reference: "order-2" });
    expect(mock.last.url).toContain("/invoice");
    expect(result.redirectUrl).toBe("https://nowpayments.io/invoice/inv_1");
  });

  it("verifies x-nowpayments-sig (HMAC-SHA512 over KEY-SORTED JSON)", async () => {
    const np = new NowPaymentsProvider(mockContext(new MockFetch([]), creds));
    // Deliberately author the body with keys OUT of order; only the sorted form must verify.
    const body = JSON.stringify({ payment_status: "finished", payment_id: 123, order_id: "order-1", price_amount: 100, price_currency: "usd" });
    const sorted = JSON.stringify({ order_id: "order-1", payment_id: 123, payment_status: "finished", price_amount: 100, price_currency: "usd" });
    const sig = hmac("sha512", creds.ipnSecret, sorted);
    const event = await np.parseWebhook({ body, headers: { "x-nowpayments-sig": sig } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("order-1");
    expect(event.amount).toEqual({ amount: 10000, currency: "USD" });
  });

  it("rejects a signature computed over the raw (unsorted) body", async () => {
    const np = new NowPaymentsProvider(mockContext(new MockFetch([]), creds));
    const body = JSON.stringify({ payment_status: "finished", payment_id: 123, price_amount: 100, price_currency: "usd" });
    const wrong = hmac("sha512", creds.ipnSecret, body); // raw order — must fail
    await expect(
      (async () => np.parseWebhook({ body, headers: { "x-nowpayments-sig": wrong } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});

// ─── OpenNode ────────────────────────────────────────────────────────────────
describe("OpenNodeProvider", () => {
  const creds = { apiKey: "on_api" };

  it("creates a charge and converts satoshis to a BTC amount", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/charges",
        method: "POST",
        response: {
          json: {
            data: {
              id: "on_1",
              status: "unpaid",
              amount: 210000, // satoshis
              fiat_value: 100,
              currency: "USD",
              hosted_checkout_url: "https://checkout.opennode.com/on_1",
              chain_invoice: { address: "bc1qopennode" },
              lightning_invoice: { payreq: "lnbc..." },
              order_id: "ord-1",
            },
          },
        },
      },
    ]);
    const on = new OpenNodeProvider(mockContext(mock, creds));
    const result = await on.charge({ amount: money(10000, "USD"), reference: "ord-1" });

    expect(mock.last.headers.authorization).toBe("on_api"); // raw key, no Bearer
    const body = mock.last.body as { amount: number; currency: string };
    expect(body.amount).toBe(100); // major-unit USD
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://checkout.opennode.com/on_1");
    expect(result.crypto?.amount).toEqual({ amount: "0.00210000", asset: "BTC" });
    expect(result.crypto?.address).toBe("bc1qopennode");
    expect(result.crypto?.fiatEquivalent).toEqual({ amount: 10000, currency: "USD" });
  });

  it("verifies the form-encoded callback (hashed_order = HMAC-SHA256 of the id, keyed with API key)", async () => {
    const on = new OpenNodeProvider(mockContext(new MockFetch([]), creds));
    const id = "on_1";
    const hashedOrder = hmac("sha256", creds.apiKey, id);
    const body = new URLSearchParams({ id, status: "paid", order_id: "ord-1", fiat_value: "100", currency: "USD", hashed_order: hashedOrder }).toString();
    const event = await on.parseWebhook({ body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("ord-1");
    expect(event.amount).toEqual({ amount: 10000, currency: "USD" });
  });

  it("rejects a callback whose hashed_order doesn't match", async () => {
    const on = new OpenNodeProvider(mockContext(new MockFetch([]), creds));
    const body = new URLSearchParams({ id: "on_1", status: "paid", hashed_order: "deadbeef" }).toString();
    await expect(
      (async () => on.parseWebhook({ body, headers: { "content-type": "application/x-www-form-urlencoded" } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("declares refund unsupported", async () => {
    const on = new OpenNodeProvider(mockContext(new MockFetch([]), creds));
    expect(on.capabilities.refund).toBe(false);
    await expect(on.refund({ chargeId: "on_1" })).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});
