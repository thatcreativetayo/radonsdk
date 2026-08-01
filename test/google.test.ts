import { describe, expect, it, vi } from "vitest";
import { Radon } from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";

function googleFetchMock() {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "ya29.fake" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("userinfo")) {
      return new Response(
        JSON.stringify({
          sub: "google-uid-1",
          email: "guser@gmail.com",
          email_verified: true,
          name: "G User",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
}

describe("Google OAuth provider", () => {
  it("builds an auth URL with the expected params", () => {
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: "s" },
      providers: {
        google: {
          clientId: "cid",
          clientSecret: "csecret",
          redirectUri: "https://app.test/cb",
        },
      },
    });
    const url = new URL(auth.google.getAuthUrl({ state: "xyz" }));
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/cb");
    expect(url.searchParams.get("state")).toBe("xyz");
    expect(url.searchParams.get("scope")).toContain("email");
  });

  it("exchanges a code, fetches userinfo, and resolves a user", async () => {
    const fetchMock = googleFetchMock();
    const adapter = new MemoryAdapter();
    const auth = new Radon({
      adapter,
      session: { secret: "s" },
      providers: {
        google: {
          clientId: "cid",
          clientSecret: "csecret",
          redirectUri: "https://app.test/cb",
          fetch: fetchMock as unknown as typeof fetch,
        },
      },
    });
    const { user, created, profile } = await auth.google.handleCallback("auth-code");
    expect(created).toBe(true);
    expect(user.email).toBe("guser@gmail.com");
    expect(user.emailVerified).toBe(true);
    expect(profile.sub).toBe("google-uid-1");
  });

  it("merges a Google login onto an existing verified-email account", async () => {
    const adapter = new MemoryAdapter();
    const auth = new Radon({
      adapter,
      session: { secret: "s" },
      providers: {
        emailPassword: { sender: { send: async () => ({ provider: "x" }) } },
        google: {
          clientId: "cid",
          clientSecret: "csecret",
          redirectUri: "https://app.test/cb",
          fetch: googleFetchMock() as unknown as typeof fetch,
        },
      },
    });
    // Pre-create a user via password signup, then verify their email manually.
    const { user } = await auth.emailPassword.signup({
      email: "guser@gmail.com",
      password: "password123",
    });
    await adapter.updateUser(user.id, { emailVerified: true });

    const result = await auth.google.handleCallback("code");
    expect(result.created).toBe(false);
    expect(result.user.id).toBe(user.id);
  });
});
