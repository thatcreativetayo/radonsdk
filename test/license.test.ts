import { describe, expect, it, vi } from "vitest";
import { Radon, LicenseRequiredError, LicenseInvalidError } from "../src/index.js";
import { maskEmail } from "../src/pro/license.js";
import { MemoryAdapter } from "../src/adapters/memory.js";

const SECRET = "pro-test-secret";

/** A fake license verify endpoint. */
function licenseFetch(response: Record<string, unknown>, ok = true) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(response), {
      status: ok ? 200 : 500,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("license gate", () => {
  it("throws LicenseRequired when a pro provider is configured without a key", async () => {
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      providers: {
        oauth: { github: { preset: "github", clientId: "x", clientSecret: "y", redirectUri: "https://a/cb" } },
      },
    });
    // Pro getter blocked before init.
    expect(() => auth.oauth("github")).toThrow(LicenseRequiredError);
    // init() surfaces the missing-license error.
    await expect(auth.init()).rejects.toBeInstanceOf(LicenseRequiredError);
  });

  it("unlocks pro providers after a successful license check", async () => {
    const fetchMock = licenseFetch({ valid: true, email: "buyer@example.com" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "radon_test-key-0001",
      license: { fetch: fetchMock as unknown as typeof fetch, watermark: false },
      providers: {
        oauth: { github: { preset: "github", clientId: "x", clientSecret: "y", redirectUri: "https://a/cb" } },
        totp: {},
      },
    });
    await auth.init();
    expect(auth.licensed).toBe(true);
    expect(auth.oauth("github").name).toBe("GitHub");
    expect(auth.totp).toBeTruthy();
    // The endpoint was pinged exactly once (cached for process lifetime).
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("caches the license check — no second network call", async () => {
    const fetchMock = licenseFetch({ valid: true, email: "buyer@example.com" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "radon_test-key-0002",
      license: { fetch: fetchMock as unknown as typeof fetch, watermark: false },
      providers: { totp: {} },
    });
    await auth.init();
    await auth.init(); // second init should not re-ping
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("throws LicenseInvalid when the endpoint rejects the key", async () => {
    const fetchMock = licenseFetch({ valid: false });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "radon_bad-key",
      license: { fetch: fetchMock as unknown as typeof fetch, watermark: false },
      providers: { phoneOtp: { sender: { send: async () => ({ provider: "x" }) } } },
    });
    await expect(auth.init()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("sends { key } to the /verify endpoint (no domain-lock)", async () => {
    const fetchMock = licenseFetch({ valid: true, email: "buyer@example.com" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "radon_test-key-0003",
      license: { fetch: fetchMock as unknown as typeof fetch, watermark: false },
      providers: { totp: {} },
    });
    await auth.init();
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.key).toBe("radon_test-key-0003");
    // No domain-lock fields are sent anymore.
    expect(body.instanceId).toBeUndefined();
    expect(body.licenseKey).toBeUndefined();
  });

  it("prints a masked-email watermark on successful init", async () => {
    const fetchMock = licenseFetch({ valid: true, email: "alice@example.com" });
    const logs: string[] = [];
    // Watermark uses console.log; capture it.
    const spy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
      logs.push(String(m));
    });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "radon_test-key-0004",
      license: { fetch: fetchMock as unknown as typeof fetch },
      providers: { totp: {} },
    });
    await auth.init();
    spy.mockRestore();
    expect(logs.some((l) => l.includes("[radon] licensed to: a***@example.com"))).toBe(true);
  });

  it("free-tier providers work without any license or init()", async () => {
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      providers: {
        emailPassword: { sender: { send: async () => ({ provider: "x" }) } },
      },
    });
    const { user } = await auth.emailPassword.signup({ email: "f@b.com", password: "password123" });
    expect(user.email).toBe("f@b.com");
  });
});

describe("maskEmail", () => {
  it("keeps first local char + full domain", () => {
    expect(maskEmail("alice@example.com")).toBe("a***@example.com");
    expect(maskEmail("bob@radon.dev")).toBe("b***@radon.dev");
  });
  it("falls back for missing/invalid emails", () => {
    expect(maskEmail(undefined)).toBe("***");
    expect(maskEmail("notanemail")).toBe("***");
  });
});
