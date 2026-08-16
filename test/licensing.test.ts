import { describe, expect, it, vi } from "vitest";
import { RadonPayments } from "../src/core/payments.js";
import { registerProvider } from "../src/core/registry.js";
import { LicenseClient, maskEmail } from "../src/pro/license.js";
import { FREE_PROVIDERS, isProProvider } from "../src/core/tiers.js";
import { LicenseInvalidError, LicenseRequiredError } from "../src/errors.js";
import { money } from "../src/core/money.js";
import { FakeProvider } from "./helpers.js";

// Bind the working FakeProvider impl to a FREE slug and a PRO slug. Custom
// registrations override built-ins, so no real Stripe/Adyen code runs; vitest
// isolates the module registry per file, so this doesn't leak into other suites.
registerProvider("stripe", async () => FakeProvider); // free
registerProvider("adyen", async () => FakeProvider); // pro

/** A `/verify` fetch returning a fixed status/body, recording call count. */
function licenseFetch(body: unknown, ok = true): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fn = (async () => {
    calls++;
    return new Response(JSON.stringify(body), {
      status: ok ? 200 : 500,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetch: fn, calls: () => calls };
}

const throwingFetch = (async () => {
  throw new Error("network down");
}) as unknown as typeof fetch;

describe("tiers", () => {
  it("marks exactly the five free providers as free", () => {
    expect([...FREE_PROVIDERS].sort()).toEqual(["bachs", "opay", "paypal", "paystack", "stripe"]);
    for (const free of ["stripe", "paystack", "paypal", "opay", "bachs"]) {
      expect(isProProvider(free)).toBe(false);
    }
    for (const pro of ["adyen", "coinbase", "flutterwave", "razorpay", "wise"]) {
      expect(isProProvider(pro)).toBe(true);
    }
    // Case-insensitive; BYO/unknown slugs are Pro by default.
    expect(isProProvider("Stripe")).toBe(false);
    expect(isProProvider("my-custom-psp")).toBe(true);
  });
});

describe("LicenseClient", () => {
  it("verifies a valid key, caches the result, and prints the watermark", async () => {
    const logs: string[] = [];
    const f = licenseFetch({ valid: true, email: "alice@example.com" });
    const client = new LicenseClient({ licenseKey: "radon_x", fetch: f.fetch, log: (m) => logs.push(m) });

    const status = await client.verify();
    expect(status.valid).toBe(true);
    expect(client.isValid).toBe(true);
    expect(logs).toEqual(["[radon] licensed to: a***@example.com"]);

    // Cached: a second verify() does not hit the network again.
    await client.verify();
    expect(f.calls()).toBe(1);
  });

  it("throws LicenseInvalidError for an invalid/revoked key", async () => {
    const f = licenseFetch({ valid: false });
    const client = new LicenseClient({ licenseKey: "radon_bad", fetch: f.fetch, watermark: false });
    await expect(client.verify()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("fails closed on a network error", async () => {
    const client = new LicenseClient({ licenseKey: "radon_x", fetch: throwingFetch, watermark: false });
    await expect(client.verify()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("throws LicenseInvalidError when no key is provided", async () => {
    const f = licenseFetch({ valid: true });
    const client = new LicenseClient({ licenseKey: "   ", fetch: f.fetch, watermark: false });
    await expect(client.verify()).rejects.toBeInstanceOf(LicenseInvalidError);
    expect(f.calls()).toBe(0); // never reaches the network
  });

  it("masks emails for the watermark", () => {
    expect(maskEmail("alice@example.com")).toBe("a***@example.com");
    expect(maskEmail(undefined)).toBe("***");
    expect(maskEmail("not-an-email")).toBe("***");
  });
});

describe("RadonPayments Free/Pro gating", () => {
  it("lets a FREE provider charge with no license and no init()", async () => {
    const payments = new RadonPayments({ providers: { stripe: {} }, now: () => new Date("2026-01-01") });
    const result = await payments.charge({ amount: money(1999, "USD") });
    expect(result.status).toBe("succeeded");
    expect(payments.isLicensed).toBe(false); // never needed a license
  });

  it("blocks a PRO provider with LicenseRequiredError when no license is configured", async () => {
    const payments = new RadonPayments({ providers: { adyen: {} } });
    await expect(payments.charge({ amount: money(100, "USD") })).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("throws LicenseRequiredError from init() when a Pro provider has no license key", async () => {
    const payments = new RadonPayments({ providers: { adyen: {} } });
    await expect(payments.init()).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("unlocks a PRO provider after init() with a valid license", async () => {
    const f = licenseFetch({ valid: true, email: "dev@radon.test" });
    const payments = new RadonPayments({
      providers: { adyen: {} },
      license: { key: "radon_ok", fetch: f.fetch, watermark: false },
      now: () => new Date("2026-01-01"),
    });
    // Gated before init()...
    await expect(payments.charge({ amount: money(100, "USD") })).rejects.toBeInstanceOf(LicenseRequiredError);
    // ...unlocked after.
    await payments.init();
    expect(payments.isLicensed).toBe(true);
    const result = await payments.charge({ amount: money(100, "USD") });
    expect(result.status).toBe("succeeded");
  });

  it("throws LicenseInvalidError from init() when the license is rejected", async () => {
    const f = licenseFetch({ valid: false });
    const payments = new RadonPayments({
      providers: { adyen: {} },
      license: { key: "radon_bad", fetch: f.fetch, watermark: false },
    });
    await expect(payments.init()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("reads the license key from RADON_LICENSE_KEY as a fallback", async () => {
    const f = licenseFetch({ valid: true, email: "env@radon.test" });
    vi.stubEnv("RADON_LICENSE_KEY", "radon_from_env");
    try {
      const payments = new RadonPayments({
        providers: { adyen: {} },
        license: { fetch: f.fetch, watermark: false }, // key omitted → env fallback
      });
      await payments.init();
      expect(payments.isLicensed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
