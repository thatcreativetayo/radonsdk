import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BachsProvider } from "../../src/providers/bachs.js";
import { money } from "../../src/core/money.js";
import { InvalidConfigError, WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { secretKey: "sk_sandbox_x", webhookSecret: "whsec_bachs" };
// mockContext pins now() to this instant; webhook timestamps are relative to it.
const NOW_SEC = Math.floor(new Date("2026-01-01T00:00:00Z").getTime() / 1000);

function sign(body: string, ts: number, secret = CREDS.webhookSecret): string {
  return createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
}

describe("BachsProvider.charge", () => {
  it("creates a checkout with a DECIMAL-STRING amount (not minor units) and returns the redirect", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/checkout/sessions",
        method: "POST",
        response: { json: { id: "chk_1", checkout_url: "https://checkout.bachs.io/chk_1", status: "open", payment_id: "pay_1" } },
      },
    ]);
    const bachs = new BachsProvider(mockContext(mock, CREDS));
    const result = await bachs.charge({ amount: money(150000, "NGN"), customer: { email: "a@b.com" }, reference: "order-1" });

    expect(mock.last.headers.authorization).toBe("Bearer sk_sandbox_x");
    const body = mock.last.body as { price: { amount: string; currency: string }; reference: string };
    expect(body.price).toEqual({ amount: "1500.00", currency: "NGN" }); // ₦150000 minor → "1500.00"
    expect(body.reference).toBe("order-1");
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://checkout.bachs.io/chk_1");
    expect(result.id).toBe("chk_1");
    expect(result.amount).toEqual({ amount: 150000, currency: "NGN" }); // unchanged Radon minor units
  });

  it("rejects a live key while in test mode", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), { secretKey: "sk_live_x" }, "test"));
    await expect(bachs.charge({ amount: money(1000, "USD") })).rejects.toBeInstanceOf(InvalidConfigError);
  });

  it("rejects a sandbox key while in live mode", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), { secretKey: "sk_sandbox_x" }, "live"));
    await expect(bachs.charge({ amount: money(1000, "USD") })).rejects.toBeInstanceOf(InvalidConfigError);
  });
});

describe("BachsProvider.refund", () => {
  it("refunds a payment with a decimal amount", async () => {
    const mock = new MockFetch([
      { url: "/v1/refunds", method: "POST", response: { json: { id: "ref_1", status: "pending", amount: "15.00", currency: "USD" } } },
    ]);
    const bachs = new BachsProvider(mockContext(mock, CREDS));
    const result = await bachs.refund({ chargeId: "pay_1", amount: money(1500, "USD") });
    const body = mock.last.body as { payment_id: string; amount: string };
    expect(body.payment_id).toBe("pay_1");
    expect(body.amount).toBe("15.00");
    expect(result.id).toBe("ref_1");
    expect(result.status).toBe("pending");
  });
});

describe("BachsProvider.createSubscription", () => {
  it("opens a recurring checkout and returns its redirect (no direct create endpoint)", async () => {
    const mock = new MockFetch([
      { url: "/v1/checkout/sessions", method: "POST", response: { json: { id: "chk_s", checkout_url: "https://checkout.bachs.io/chk_s", subscription_id: "sub_1", status: "open" } } },
    ]);
    const bachs = new BachsProvider(mockContext(mock, CREDS));
    const result = await bachs.createSubscription({ customer: { email: "a@b.com" }, planId: "prod_recurring" });
    const body = mock.last.body as { product_cart: Array<{ product_id: string }> };
    expect(body.product_cart[0]!.product_id).toBe("prod_recurring");
    expect(result.redirectUrl).toBe("https://checkout.bachs.io/chk_s");
    expect(result.status).toBe("incomplete");
  });

  it("requires a planId", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), CREDS));
    await expect(bachs.createSubscription({ customer: { email: "a@b.com" } })).rejects.toBeInstanceOf(InvalidConfigError);
  });
});

describe("BachsProvider.parseWebhook", () => {
  it("verifies HMAC-SHA256 over `${timestamp}.${body}` and normalizes the event", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({ id: "evt_1", type: "collection.succeeded", data: { id: "pay_1", reference: "order-1", amount: "1500.00", currency: "NGN" } });
    const sig = sign(body, NOW_SEC);
    const event = await bachs.parseWebhook({ body, headers: { "bachs-signature": `t=${NOW_SEC},v1=${sig}` } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("pay_1");
    expect(event.amount).toEqual({ amount: 150000, currency: "NGN" }); // decimal → minor units
  });

  it("maps subscription and dispute events", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), CREDS));
    for (const [type, expected] of [
      ["customer.subscription.deleted", "subscription.cancelled"],
      ["dispute.created", "dispute.opened"],
      ["refund.paid", "refund.issued"],
    ] as const) {
      const body = JSON.stringify({ id: "evt", type, data: { id: "x" } });
      const event = await bachs.parseWebhook({ body, headers: { "bachs-signature": `t=${NOW_SEC},v1=${sign(body, NOW_SEC)}` } });
      expect(event.type).toBe(expected);
    }
  });

  it("rejects a delivery outside the 300s replay window", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), CREDS));
    const stale = NOW_SEC - 400;
    const body = JSON.stringify({ id: "evt_2", type: "collection.succeeded", data: {} });
    const sig = sign(body, stale);
    await expect(
      (async () => bachs.parseWebhook({ body, headers: { "bachs-signature": `t=${stale},v1=${sig}` } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("rejects a forged signature", async () => {
    const bachs = new BachsProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({ id: "evt_3", type: "collection.succeeded", data: {} });
    await expect(
      (async () => bachs.parseWebhook({ body, headers: { "bachs-signature": `t=${NOW_SEC},v1=deadbeef` } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});
