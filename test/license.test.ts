import { beforeEach, describe, expect, it, vi } from "vitest";
import { Radon, LicenseRequiredError, LicenseInvalidError } from "../src/index.js";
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
    const fetchMock = licenseFetch({ valid: true, plan: "pro" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "RDN-TEST-KEY0-0001",
      license: { fetch: fetchMock as unknown as typeof fetch, appUrl: "https://app.test" },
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
    const fetchMock = licenseFetch({ valid: true, plan: "pro" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "RDN-TEST-KEY0-0002",
      license: { fetch: fetchMock as unknown as typeof fetch, appUrl: "https://app.test" },
      providers: { totp: {} },
    });
    await auth.init();
    await auth.init(); // second init should not re-ping
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("throws LicenseInvalid when the endpoint rejects the key", async () => {
    const fetchMock = licenseFetch({ valid: false, reason: "unknown_key" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "RDN-BAD0-BAD0-BAD0",
      license: { fetch: fetchMock as unknown as typeof fetch, appUrl: "https://app.test" },
      providers: { phoneOtp: { sender: { send: async () => ({ provider: "x" }) } } },
    });
    await expect(auth.init()).rejects.toBeInstanceOf(LicenseInvalidError);
  });

  it("sends the domain-lock instanceId to the endpoint", async () => {
    const fetchMock = licenseFetch({ valid: true, plan: "pro" });
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      licenseKey: "RDN-TEST-KEY0-0003",
      license: { fetch: fetchMock as unknown as typeof fetch, appUrl: "https://myapp.example.com" },
      providers: { totp: {} },
    });
    await auth.init();
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.licenseKey).toBe("RDN-TEST-KEY0-0003");
    expect(typeof body.instanceId).toBe("string");
    expect(body.instanceId.length).toBeGreaterThan(0);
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
