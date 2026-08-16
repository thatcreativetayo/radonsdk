import { describe, expect, it } from "vitest";
import { StripeProvider } from "../../src/providers/stripe.js";
import { hmac } from "../../src/core/signature.js";
import { money } from "../../src/core/money.js";
import { WebhookSignatureError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { secretKey: "sk_test_123", webhookSecret: "whsec_test" };

describe("StripeProvider.charge", () => {
  it("creates a PaymentIntent with the right URL, auth, and minor-unit amount", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/payment_intents",
        method: "POST",
        response: {
          json: { id: "pi_1", amount: 1999, currency: "usd", status: "succeeded", created: 1735689600 },
        },
      },
    ]);
    const stripe = new StripeProvider(mockContext(mock, CREDS));

    const result = await stripe.charge({
      amount: money(1999, "USD"),
      paymentMethod: { type: "card", token: "pm_card_visa" },
      idempotencyKey: "idem_1",
    });

    expect(mock.last.url).toBe("https://api.stripe.com/v1/payment_intents");
    expect(mock.last.headers["authorization"]).toBe("Bearer sk_test_123");
    expect(mock.last.headers["idempotency-key"]).toBe("idem_1");
    const body = mock.last.body as Record<string, string>;
    expect(body["amount"]).toBe("1999");
    expect(body["currency"]).toBe("usd");
    expect(body["payment_method"]).toBe("pm_card_visa");
    expect(body["confirm"]).toBe("true");

    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 1999, currency: "USD" });
    expect(result.provider).toBe("stripe");
  });

  it("maps requires_action to a redirect", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/payment_intents",
        response: {
          json: {
            id: "pi_2",
            amount: 5000,
            currency: "usd",
            status: "requires_action",
            next_action: { redirect_to_url: { url: "https://hooks.stripe.com/redirect/abc" } },
          },
        },
      },
    ]);
    const stripe = new StripeProvider(mockContext(mock, CREDS));
    const result = await stripe.charge({ amount: money(5000, "USD") });
    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://hooks.stripe.com/redirect/abc");
  });

  it("surfaces a provider error as a typed ProviderApiError", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/payment_intents",
        response: { status: 402, json: { error: { message: "Your card was declined.", code: "card_declined" } } },
      },
    ]);
    const stripe = new StripeProvider(mockContext(mock, CREDS));
    await expect(stripe.charge({ amount: money(100, "USD") })).rejects.toMatchObject({
      provider: "stripe",
      status: 402,
      providerCode: "card_declined",
    });
  });
});

describe("StripeProvider.refund", () => {
  it("refunds a payment intent, partial amount", async () => {
    const mock = new MockFetch([
      {
        url: "/v1/refunds",
        response: { json: { id: "re_1", amount: 500, currency: "usd", status: "succeeded", created: 1735689600 } },
      },
    ]);
    const stripe = new StripeProvider(mockContext(mock, CREDS));
    const result = await stripe.refund({ chargeId: "pi_1", amount: money(500, "USD") });
    const body = mock.last.body as Record<string, string>;
    expect(body["payment_intent"]).toBe("pi_1");
    expect(body["amount"]).toBe("500");
    expect(result.status).toBe("succeeded");
    expect(result.amount).toEqual({ amount: 500, currency: "USD" });
  });
});

describe("StripeProvider.parseWebhook", () => {
  function sign(body: string, secret = "whsec_test", timestamp = "1735689600"): string {
    const v1 = hmac("sha256", secret, `${timestamp}.${body}`);
    return `t=${timestamp},v1=${v1}`;
  }

  it("verifies a valid signature and normalizes the event", async () => {
    const stripe = new StripeProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({
      id: "evt_1",
      type: "payment_intent.succeeded",
      created: 1735689600,
      data: { object: { id: "pi_1", amount: 1999, currency: "usd" } },
    });
    const event = await stripe.parseWebhook({ body, headers: { "stripe-signature": sign(body) } });
    expect(event.type).toBe("payment.succeeded");
    expect(event.provider).toBe("stripe");
    expect(event.objectId).toBe("pi_1");
    expect(event.amount).toEqual({ amount: 1999, currency: "USD" });
  });

  it("rejects a tampered body", async () => {
    const stripe = new StripeProvider(mockContext(new MockFetch([]), CREDS));
    const body = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded", data: { object: {} } });
    const sig = sign(body);
    const tampered = body.replace("evt_1", "evt_hacked");
    // parseWebhook may be sync (throws) or async (rejects); wrap so either works.
    await expect(
      (async () => stripe.parseWebhook({ body: tampered, headers: { "stripe-signature": sig } }))(),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it("maps subscription + dispute event types", async () => {
    const stripe = new StripeProvider(mockContext(new MockFetch([]), CREDS));
    for (const [providerType, normalized] of [
      ["customer.subscription.deleted", "subscription.cancelled"],
      ["charge.dispute.created", "dispute.opened"],
      ["invoice.paid", "invoice.paid"],
    ] as const) {
      const body = JSON.stringify({ id: "evt", type: providerType, data: { object: { id: "x" } } });
      const event = await stripe.parseWebhook({ body, headers: { "stripe-signature": sign(body) } });
      expect(event.type).toBe(normalized);
    }
  });
});

describe("StripeProvider capabilities", () => {
  it("declares its capabilities", () => {
    const stripe = new StripeProvider(mockContext(new MockFetch([]), CREDS));
    expect(stripe.capabilities.subscriptions).toBe(true);
    expect(stripe.capabilities.crypto).toBe(false);
  });
});
