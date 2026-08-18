import { describe, expect, it, vi } from "vitest";
import { RadonAI } from "../src/core/ai.js";
import { registerProvider } from "../src/core/registry.js";
import { LicenseClient, maskEmail } from "../src/pro/license.js";
import { FREE_PROVIDERS, isProProvider } from "../src/core/tiers.js";
import { LicenseInvalidError, LicenseRequiredError } from "../src/errors.js";
import { FakeProvider } from "./helpers.js";

// Bind the working FakeProvider impl to a FREE slug and a PRO slug. Custom
// registrations override built-ins, so no real provider code runs; vitest
// isolates the module registry per file, so this doesn't leak into other suites.
registerProvider("openai", async () => FakeProvider); // free
registerProvider("mistral", async () => FakeProvider); // pro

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
    expect([...FREE_PROVIDERS].sort()).toEqual(["anthropic", "groq", "openai"]);
    for (const free of ["openai", "anthropic", "groq"]) {
      expect(isProProvider(free)).toBe(false);
    }
    for (const pro of ["google", "mistral", "deepseek", "openrouter", "xai", "together", "ollama"]) {
      expect(isProProvider(pro)).toBe(true);
    }
    // Case-insensitive; BYO/unknown slugs are Pro by default.
    expect(isProProvider("OpenAI")).toBe(false);
    expect(isProProvider("my-custom-llm")).toBe(true);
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

describe("RadonAI provider-level gating", () => {
  it("lets a FREE provider chat with no license and no init()", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    const result = await ai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(result.content).toBe("ok");
    expect(ai.isLicensed).toBe(false); // never needed a license
  });

  it("blocks a PRO provider with LicenseRequiredError when no license is configured", async () => {
    const ai = new RadonAI({ providers: { mistral: {} } });
    await expect(ai.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(
      LicenseRequiredError,
    );
  });

  it("throws LicenseRequiredError from init() when a Pro provider has no license key", async () => {
    const ai = new RadonAI({ providers: { mistral: {} } });
    await expect(ai.init()).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("unlocks a PRO provider after init() with a valid license", async () => {
    const f = licenseFetch({ valid: true, email: "dev@radon.test" });
    const ai = new RadonAI({
      providers: { mistral: {} },
      license: { key: "radon_ok", fetch: f.fetch, watermark: false },
    });
    await expect(ai.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(
      LicenseRequiredError,
    );
    await ai.init();
    expect(ai.isLicensed).toBe(true);
    const result = await ai.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(result.content).toBe("ok");
  });

  it("throws LicenseInvalidError from init() when the license is rejected", async () => {
    const f = licenseFetch({ valid: false });
    const ai = new RadonAI({
      providers: { mistral: {} },
      license: { key: "radon_bad", fetch: f.fetch, watermark: false },
    });
    await expect(ai.init()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("reads the license key from RADON_LICENSE_KEY as a fallback", async () => {
    const f = licenseFetch({ valid: true, email: "env@radon.test" });
    vi.stubEnv("RADON_LICENSE_KEY", "radon_from_env");
    try {
      const ai = new RadonAI({
        providers: { mistral: {} },
        license: { fetch: f.fetch, watermark: false },
      });
      await ai.init();
      expect(ai.isLicensed).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("RadonAI feature-level gating (Pro features on a FREE provider)", () => {
  it("blocks embeddings without a license, even on the free openai provider", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    await expect(ai.embed({ input: "hello" })).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("blocks vision/multimodal input without a license", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    await expect(
      ai.chat({
        messages: [
          {
            role: "user",
            content: [{ type: "image", source: { url: "https://example.com/x.png" } }],
          },
        ],
      }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("blocks structured output / JSON mode without a license", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    await expect(
      ai.chat({ messages: [{ role: "user", content: "hi" }], responseFormat: "json" }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("blocks fallback chains without a license", async () => {
    const ai = new RadonAI({ providers: { openai: {} } });
    await expect(
      ai.chat({ messages: [{ role: "user", content: "hi" }], fallback: ["openai"] }),
    ).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("allows those Pro features once licensed", async () => {
    const f = licenseFetch({ valid: true, email: "dev@radon.test" });
    const ai = new RadonAI({
      providers: { openai: {} },
      license: { key: "radon_ok", fetch: f.fetch, watermark: false },
    });
    await ai.init();
    const emb = await ai.embed({ input: ["a", "b"] });
    expect(emb.embeddings).toHaveLength(2);
    const res = await ai.chat({ messages: [{ role: "user", content: "hi" }], responseFormat: "json" });
    expect(res.content).toBe("ok");
  });
});
