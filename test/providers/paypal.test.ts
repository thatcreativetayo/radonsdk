import { describe, expect, it } from "vitest";
import { PayPalProvider } from "../../src/providers/paypal.js";
import { money } from "../../src/core/money.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = { clientId: "cid", clientSecret: "csecret", webhookId: "WH-1" };

function withToken(routes: ConstructorParameters<typeof MockFetch>[0]): MockFetch {
  return new MockFetch([
    { url: "/v1/oauth2/token", response: { json: { access_token: "A_TOKEN", expires_in: 3600 } } },
    ...routes,
  ]);
}

describe("PayPalProvider.charge", () => {
  it("fetches an OAuth token then creates an Orders v2 order with a decimal amount", async () => {
    const mock = withToken([
      {
        url: "/v2/checkout/orders",
        method: "POST",
        response: {
          json: {
            id: "ORDER1",
            status: "CREATED",
            links: [{ rel: "approve", href: "https://paypal.com/approve/ORDER1" }],
            purchase_units: [{ amount: { currency_code: "USD", value: "19.99" } }],
          },
        },
      },
    ]);
    const paypal = new PayPalProvider(mockContext(mock, CREDS));
    const result = await paypal.charge({ amount: money(1999, "USD"), returnUrl: "https://app/return" });

    // OAuth first, order second.
    expect(mock.requests[0]!.url).toContain("/v1/oauth2/token");
    expect(mock.requests[0]!.headers["authorization"]).toMatch(/^Basic /);
    const orderReq = mock.requests[1]!;
    expect(orderReq.headers["authorization"]).toBe("Bearer A_TOKEN");
    const body = orderReq.body as { intent: string; purchase_units: Array<{ amount: { value: string } }> };
    expect(body.intent).toBe("CAPTURE");
    expect(body.purchase_units[0]!.amount.value).toBe("19.99"); // decimal string, not 1999

    expect(result.status).toBe("requires_action");
    expect(result.redirectUrl).toBe("https://paypal.com/approve/ORDER1");
  });

  it("captures an approved order on retrieveCharge and returns the capture id", async () => {
    const mock = withToken([
      {
        url: /\/v2\/checkout\/orders\/ORDER1$/,
        method: "GET",
        response: { json: { id: "ORDER1", status: "APPROVED", purchase_units: [{ amount: { currency_code: "USD", value: "19.99" } }] } },
      },
      {
        url: "/v2/checkout/orders/ORDER1/capture",
        method: "POST",
        response: {
          json: {
            id: "ORDER1",
            status: "COMPLETED",
            purchase_units: [
              { amount: { currency_code: "USD", value: "19.99" }, payments: { captures: [{ id: "CAP1", status: "COMPLETED", amount: { currency_code: "USD", value: "19.99" } }] } },
            ],
          },
        },
      },
    ]);
    const paypal = new PayPalProvider(mockContext(mock, CREDS));
    const result = await paypal.retrieveCharge("ORDER1");
    expect(result.status).toBe("succeeded");
    expect(result.id).toBe("CAP1"); // refunds act on the capture id
    expect(result.amount).toEqual({ amount: 1999, currency: "USD" });
  });
});

describe("PayPalProvider.parseWebhook", () => {
  it("verifies via the API round-trip and normalizes", async () => {
    const mock = withToken([
      {
        url: "/v1/notifications/verify-webhook-signature",
        method: "POST",
        response: { json: { verification_status: "SUCCESS" } },
      },
    ]);
    const paypal = new PayPalProvider(mockContext(mock, CREDS));
    const event = await paypal.parseWebhook({
      body: JSON.stringify({
        id: "WH-EVT-1",
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "CAP1", amount: { value: "19.99", currency_code: "USD" } },
      }),
      headers: {
        "paypal-transmission-id": "tid",
        "paypal-transmission-sig": "sig",
        "paypal-transmission-time": "2026-01-01T00:00:00Z",
        "paypal-cert-url": "https://paypal.com/cert",
        "paypal-auth-algo": "SHA256withRSA",
      },
    });
    expect(event.type).toBe("payment.succeeded");
    expect(event.objectId).toBe("CAP1");
    expect(event.amount).toEqual({ amount: 1999, currency: "USD" });
  });

  it("rejects when verification_status is not SUCCESS", async () => {
    const mock = withToken([
      { url: "/v1/notifications/verify-webhook-signature", response: { json: { verification_status: "FAILURE" } } },
    ]);
    const paypal = new PayPalProvider(mockContext(mock, CREDS));
    await expect(
      paypal.parseWebhook({
        body: JSON.stringify({ id: "e", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} }),
        headers: {},
      }),
    ).rejects.toThrow(/signature/i);
  });
});
