import { describe, expect, it, vi } from "vitest";
import { RadonEngine } from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";
import {
  OAUTH_PROVIDER_IDS,
  createOAuthProvider,
  getPreset,
} from "../src/pro/oauth/index.js";

function engine() {
  return new RadonEngine({ adapter: new MemoryAdapter() });
}

describe("OAuth presets registry", () => {
  it("ships exactly 50 distinct providers", () => {
    expect(new Set(OAUTH_PROVIDER_IDS).size).toBe(50);
  });

  it("includes the headline providers", () => {
    for (const id of ["github", "microsoft", "apple", "discord", "slack", "spotify"]) {
      expect(OAUTH_PROVIDER_IDS).toContain(id);
    }
  });

  it("throws a helpful error for an unknown provider", () => {
    expect(() => getPreset("myspace")).toThrow(/Unknown OAuth provider/);
  });
});

describe("generic OAuth engine", () => {
  it("builds a GitHub authorize URL", () => {
    const gh = createOAuthProvider("github", {
      engine: engine(),
      clientId: "cid",
      clientSecret: "sec",
      redirectUri: "https://app.test/cb",
    });
    const { url } = gh.getAuthUrl({ state: "s1" });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("cid");
    expect(u.searchParams.get("state")).toBe("s1");
    expect(u.searchParams.get("scope")).toContain("read:user");
  });

  it("adds PKCE params and returns a verifier for PKCE providers", () => {
    const gl = createOAuthProvider("gitlab", {
      engine: engine(),
      clientId: "cid",
      clientSecret: "sec",
      redirectUri: "https://app.test/cb",
    });
    const { url, codeVerifier } = gl.getAuthUrl();
    expect(codeVerifier).toBeTruthy();
    const u = new URL(url);
    expect(u.searchParams.get("code_challenge")).toBeTruthy();
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("exchanges a code, maps the profile, and resolves a user (GitHub)", async () => {
    const eng = engine();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_x", token_type: "bearer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // userinfo
      return new Response(
        JSON.stringify({ id: 42, login: "octocat", name: "The Octocat", email: "octo@github.com", avatar_url: "https://a" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const gh = createOAuthProvider("github", {
      engine: eng,
      clientId: "cid",
      clientSecret: "sec",
      redirectUri: "https://app.test/cb",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const { user, created, profile } = await gh.handleCallback({ code: "abc" });
    expect(created).toBe(true);
    expect(profile.id).toBe("42");
    expect(profile.username).toBe("octocat");
    expect(user.email).toBe("octo@github.com");
  });

  it("supports a fully custom preset (provider not on the list)", async () => {
    const eng = engine();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/token")) {
        return new Response(JSON.stringify({ access_token: "t" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "u1", email: "u@acme.com" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const acme = createOAuthProvider(
      {
        id: "acme",
        name: "Acme",
        authorizationUrl: "https://acme.test/authorize",
        tokenUrl: "https://acme.test/token",
        userInfoUrl: "https://acme.test/me",
        defaultScopes: ["email"],
      },
      {
        engine: eng,
        clientId: "cid",
        clientSecret: "sec",
        redirectUri: "https://app.test/cb",
        fetch: fetchMock as unknown as typeof fetch,
      },
    );
    const { user } = await acme.handleCallback({ code: "z" });
    expect(user.email).toBe("u@acme.com");
  });
});
