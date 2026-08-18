import { beforeEach, describe, expect, it } from "vitest";
import { RadonPayments } from "../src/core/payments.js";
import { registerProvider } from "../src/core/registry.js";
import { hmac } from "../src/core/signature.js";
import { money } from "../src/core/money.js";
import { InvalidConfigError, ProviderNotConfiguredError } from "../src/errors.js";
import { FakeProvider } from "./helpers.js";
import type { ChargeResult, NormalizedEvent } from "../src/core/types.js";

// Register the reference/BYO provider once for the whole suite. Custom/BYO
// providers are Pro-gated (not in FREE_PROVIDERS), so these core-mechanics tests
// run through a verified license using a mock verify endpoint.
registerProvider("fake", async () => FakeProvider);

/** A license `/verify` fetch that always confirms the key (no network). */
const okLicenseFetch = (async () =>
  new Response(JSON.stringify({ valid: true, email: "dev@radon.test" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;

async function newPayments(
  options: Record<string, unknown> = { webhookSecret: "whsec" },
  extra: Record<string, unknown> = {},
): Promise<RadonPayments> {
  const payments = new RadonPayments({
    mode: "test",
    providers: { fake: options },
    now: () => new Date("2026-01-01T00:00:00Z"),
    license: { key: "radon_test", watermark: false, fetch: okLicenseFetch },
    ...extra,
  });
  await payments.init();
  return payments;
}

describe("configuration", () => {
  it("throws when no providers are configured", () => {
    expect(() => new RadonPayments({ providers: {} })).toThrow(InvalidConfigError);
  });

  it("infers the default provider when only one is configured", async () => {
    const payments = await newPayments();
    expect(payments.defaultProvider).toBe("fake");
    const provider = await payments.provider();
    expect(provider.name).toBe("fake");
  });

  it("rejects operations on unconfigured providers", async () => {
    const payments = await newPayments();
    await expect(payments.charge({ amount: money(100, "USD") }, { provider: "stripe" })).rejects.toThrow(
      ProviderNotConfiguredError,
    );
  });

  it("lazy-loads and caches a single provider instance", async () => {
    const payments = await newPayments();
    const a = await payments.provider("fake");
    const b = await payments.provider("fake");
    expect(a).toBe(b);
  });
});

describe("charge", () => {
  it("charges through the unified API", async () => {
    const payments = await newPayments();
    const result = await payments.charge({ amount: money(1999, "USD") });
    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 1999, currency: "USD" });
  });

  it("applies a coupon before the provider sees the amount", async () => {
    const payments = await newPayments();
    await payments.coupons.create({ code: "SAVE20", type: "percentage", value: 20 });

    const result = await payments.charge({ amount: money(1999, "USD"), coupon: "SAVE20" });
    const provider = (await payments.provider("fake")) as FakeProvider;

    // Provider was charged the discounted amount, not the original.
    expect(provider.charges[0]!.amount.amount).toBe(1599);
    expect(result.coupon).toEqual({ code: "SAVE20", amountDiscounted: 400, originalAmount: 1999 });
  });

  it("records a redemption only after a successful charge", async () => {
    const payments = await newPayments();
    await payments.coupons.create({ code: "ONCE", type: "percentage", value: 10, maxRedemptions: 1 });

    // A declined charge must NOT burn the redemption.
    await payments.charge({
      amount: money(1000, "USD"),
      coupon: "ONCE",
      paymentMethod: { type: "card", token: "fail" },
    });
    const stillAvailable = await payments.charge({ amount: money(1000, "USD"), coupon: "ONCE" });
    expect(stillAvailable.status).toBe("succeeded");
  });
});

describe("hooks & middleware", () => {
  it("fires onPaymentSucceeded", async () => {
    const payments = await newPayments();
    const seen: ChargeResult[] = [];
    payments.on("onPaymentSucceeded", (r) => void seen.push(r));
    await payments.charge({ amount: money(500, "USD") });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.status).toBe("succeeded");
  });

  it("runs charge middleware as an onion, in registration order", async () => {
    const payments = await newPayments();
    const order: string[] = [];
    payments.useMiddleware(async (input, next) => {
      order.push("outer-before");
      const r = await next(input);
      order.push("outer-after");
      return r;
    });
    payments.useMiddleware(async (input, next) => {
      order.push("inner-before");
      const r = await next(input);
      order.push("inner-after");
      return r;
    });
    await payments.charge({ amount: money(100, "USD") });
    expect(order).toEqual(["outer-before", "inner-before", "inner-after", "outer-after"]);
  });

  it("lets middleware mutate the charge input", async () => {
    const payments = await newPayments();
    payments.useMiddleware((input, next) =>
      next({ ...input, metadata: { ...input.metadata, tagged: true } }),
    );
    const result = await payments.charge({ amount: money(100, "USD") });
    expect(result.metadata.tagged).toBe(true);
  });

  it("installs a plugin bundle", async () => {
    const payments = await newPayments();
    const events: string[] = [];
    payments.use({
      name: "test-plugin",
      onPaymentSucceeded: () => void events.push("succeeded"),
      chargeMiddleware: (input, next) => next(input),
    });
    await payments.charge({ amount: money(100, "USD") });
    expect(events).toContain("succeeded");
  });

  it("isolates a throwing hook from the caller", async () => {
    const errors: unknown[] = [];
    const payments = await newPayments({ webhookSecret: "whsec" }, {
      onHookError: (err: unknown) => void errors.push(err),
    });
    payments.on("onPaymentSucceeded", () => {
      throw new Error("boom");
    });
    // The charge still resolves despite the hook throwing.
    const result = await payments.charge({ amount: money(100, "USD") });
    expect(result.status).toBe("succeeded");
    expect(errors).toHaveLength(1);
  });
});

describe("refunds & subscriptions", () => {
  it("refunds and fires onRefundIssued", async () => {
    const payments = await newPayments();
    const refunds: unknown[] = [];
    payments.on("onRefundIssued", (r) => void refunds.push(r));
    const result = await payments.refund({ chargeId: "ch_1", amount: money(500, "USD") });
    expect(result.status).toBe("succeeded");
    expect(refunds).toHaveLength(1);
  });

  it("creates a subscription", async () => {
    const payments = await newPayments();
    const result = await payments.subscriptions.create({
      customer: { email: "ada@example.com" },
      plan: { amount: money(1000, "USD"), interval: "month" },
    });
    expect(result.status).toBe("active");
  });
});

describe("webhooks", () => {
  function signed(payload: object, secret = "whsec"): { body: string; headers: Record<string, string> } {
    const body = JSON.stringify(payload);
    return { body, headers: { "x-fake-signature": hmac("sha256", secret, body) } };
  }

  it("verifies, normalizes, and dispatches an event", async () => {
    const payments = await newPayments();
    const seen: NormalizedEvent[] = [];
    payments.on("onWebhookEvent", (e) => void seen.push(e));

    const req = signed({ id: "evt_1", event: "charge.success", amount: 1999, currency: "USD" });
    const event = await payments.webhooks.handle(req);

    expect(event.type).toBe("payment.succeeded");
    expect(event.provider).toBe("fake");
    expect(event.amount).toEqual({ amount: 1999, currency: "USD" });
    expect(seen).toHaveLength(1);
  });

  it("rejects a tampered payload", async () => {
    const payments = await newPayments();
    const req = signed({ id: "evt_2", event: "charge.success" });
    req.body = req.body.replace("evt_2", "evt_hacked");
    await expect(payments.webhooks.handle(req)).rejects.toThrow(/signature/i);
  });

  it("maps a dispute event and fires onDisputeOpened", async () => {
    const payments = await newPayments();
    const disputes: NormalizedEvent[] = [];
    payments.on("onDisputeOpened", (e) => void disputes.push(e));
    await payments.webhooks.handle(signed({ id: "evt_3", event: "dispute.created", object_id: "ch_1" }));
    expect(disputes).toHaveLength(1);
    expect(disputes[0]!.type).toBe("dispute.opened");
  });
});
