import { describe, expect, it, vi } from "vitest";
import { RadonEmail } from "../src/core/email.js";
import { registerProvider } from "../src/core/registry.js";
import { LicenseClient, maskEmail } from "../src/pro/license.js";
import { FREE_PROVIDERS, isProProvider } from "../src/core/tiers.js";
import { LicenseInvalidError, LicenseRequiredError } from "../src/errors.js";
import { FakeProvider } from "./helpers.js";

// Bind the working FakeProvider impl to a FREE slug and a PRO slug. Custom
// registrations override built-ins, so no real Resend/SES code runs; vitest
// isolates the module registry per file, so this doesn't leak into other suites.
registerProvider("resend", async () => FakeProvider); // free
registerProvider("ses", async () => FakeProvider); // pro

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
  it("marks exactly the three free providers as free", () => {
    expect([...FREE_PROVIDERS].sort()).toEqual(["resend", "sendgrid", "smtp"]);
    for (const free of ["resend", "sendgrid", "smtp"]) {
      expect(isProProvider(free)).toBe(false);
    }
    for (const pro of ["ses", "postmark", "termii", "mailgun", "brevo", "zeptomail"]) {
      expect(isProProvider(pro)).toBe(true);
    }
    // Case-insensitive; BYO/unknown slugs are Pro by default.
    expect(isProProvider("Resend")).toBe(false);
    expect(isProProvider("my-custom-esp")).toBe(true);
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

    await client.verify();
    expect(f.calls()).toBe(1); // cached, no second network call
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

  it("masks emails for the watermark", () => {
    expect(maskEmail("alice@example.com")).toBe("a***@example.com");
    expect(maskEmail(undefined)).toBe("***");
    expect(maskEmail("not-an-email")).toBe("***");
  });
});

describe("RadonEmail — provider-level gating", () => {
  it("lets a FREE provider send with no license and no init()", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    const result = await email.send({ to: "ada@example.com", subject: "Hi", text: "Hi" });
    expect(result.status).toBe("queued");
    expect(email.isLicensed).toBe(false); // never needed a license
  });

  it("blocks a PRO provider with LicenseRequiredError when no license is configured", async () => {
    const email = new RadonEmail({ providers: { ses: {} }, defaultFrom: "a@acme.com" });
    await expect(email.send({ to: "x@example.com", subject: "x", text: "x" })).rejects.toBeInstanceOf(
      LicenseRequiredError,
    );
  });

  it("throws LicenseRequiredError from init() when a Pro provider has no license key", async () => {
    const email = new RadonEmail({ providers: { ses: {} } });
    await expect(email.init()).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("unlocks a PRO provider after init() with a valid license", async () => {
    const f = licenseFetch({ valid: true, email: "dev@radon.test" });
    const email = new RadonEmail({
      providers: { ses: {} },
      defaultFrom: "a@acme.com",
      license: { key: "radon_ok", fetch: f.fetch, watermark: false },
    });
    await expect(email.send({ to: "x@example.com", subject: "x", text: "x" })).rejects.toBeInstanceOf(
      LicenseRequiredError,
    );
    await email.init();
    expect(email.isLicensed).toBe(true);
    const result = await email.send({ to: "x@example.com", subject: "x", text: "x" });
    expect(result.status).toBe("queued");
  });

  it("throws LicenseInvalidError from init() when the license is rejected", async () => {
    const f = licenseFetch({ valid: false });
    const email = new RadonEmail({
      providers: { ses: {} },
      license: { key: "radon_bad", fetch: f.fetch, watermark: false },
    });
    await expect(email.init()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("reads the license key from RADON_LICENSE_KEY as a fallback", async () => {
    const f = licenseFetch({ valid: true, email: "env@radon.test" });
    vi.stubEnv("RADON_LICENSE_KEY", "radon_from_env");
    try {
      const email = new RadonEmail({ providers: { ses: {} }, license: { fetch: f.fetch, watermark: false } });
      await email.init();
      expect(email.isLicensed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("RadonEmail — feature-level gating (Pro even on a Free provider)", () => {
  it("blocks sendBatch on a FREE provider without a license", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    await expect(
      email.sendBatch([{ to: "a@example.com", subject: "x", text: "x" }]),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("blocks template management on a FREE provider without a license", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    await expect(
      email.templates.register({ id: "welcome", subject: "Hi {{name}}", html: "<p>{{name}}</p>" }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
    await expect(email.templates.list()).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("blocks webhook normalization on a FREE provider without a license", async () => {
    const email = new RadonEmail({ providers: { resend: {} }, defaultFrom: "a@acme.com" });
    await expect(
      email.webhooks.handle({ body: "{}", headers: {} }, { provider: "resend" }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("unlocks Pro features on a FREE provider once a license is verified", async () => {
    const f = licenseFetch({ valid: true, email: "dev@radon.test" });
    const email = new RadonEmail({
      providers: { resend: {} }, // FREE provider...
      defaultFrom: "a@acme.com",
      license: { key: "radon_ok", fetch: f.fetch, watermark: false },
    });
    await email.init(); // ...but a license is still required to use Pro FEATURES
    expect(email.isLicensed).toBe(true);

    const batch = await email.sendBatch([
      { to: "a@example.com", subject: "1", text: "1" },
      { to: "b@example.com", subject: "2", text: "2" },
    ]);
    expect(batch.batched).toBe(true);
    expect(batch.results).toHaveLength(2);

    await email.templates.register({ id: "welcome", subject: "Hi {{name}}", text: "Hi {{name}}" });
    expect(await email.templates.list()).toHaveLength(1);
  });
});
