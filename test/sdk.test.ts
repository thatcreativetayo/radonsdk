import { beforeEach, describe, expect, it } from "vitest";
import { Radon } from "../src/index.js";
import {
  EmailExistsError,
  InvalidCredentialsError,
  ProviderNotConfiguredError,
  TokenInvalidError,
} from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";
import { FakeSender } from "./helpers.js";

const SECRET = "test-secret-please-change";

function makeAuth() {
  const adapter = new MemoryAdapter();
  const sender = new FakeSender();
  const auth = new Radon({
    adapter,
    session: { secret: SECRET },
    appName: "TestApp",
    providers: {
      emailCode: { sender },
      magicLink: { sender, baseUrl: "https://app.test/verify" },
      emailPassword: { sender, resetUrl: "https://app.test/reset" },
    },
  });
  return { auth, adapter, sender };
}

describe("Radon SDK — email code flow", () => {
  let ctx: ReturnType<typeof makeAuth>;
  beforeEach(() => {
    ctx = makeAuth();
  });

  it("sends a code email and verifies it into a user", async () => {
    await ctx.auth.emailCode.sendCode({ email: "Alice@Example.com" });
    expect(ctx.sender.sent).toHaveLength(1);
    expect(ctx.sender.last!.to).toBe("alice@example.com");

    // Extract the code from the email text the fake sender captured.
    const code = ctx.sender.last!.text!.match(/\b(\d{6})\b/)![1]!;
    const { user, created } = await ctx.auth.emailCode.verify({
      email: "alice@example.com",
      code,
    });
    expect(created).toBe(true);
    expect(user.email).toBe("alice@example.com");
    expect(user.emailVerified).toBe(true);
  });

  it("issues a working session token after verify", async () => {
    await ctx.auth.emailCode.sendCode({ email: "a@b.com" });
    const code = ctx.sender.last!.text!.match(/\b(\d{6})\b/)![1]!;
    const { user } = await ctx.auth.emailCode.verify({ email: "a@b.com", code });

    const { token } = ctx.auth.createSessionToken(user.id);
    const loaded = await ctx.auth.getSessionUser(token);
    expect(loaded.id).toBe(user.id);
  });
});

describe("Radon SDK — magic link flow", () => {
  it("sends a signed link and verifies the token", async () => {
    const { auth, sender } = makeAuth();
    const { url } = await auth.magicLink.sendLink({ email: "m@b.com" });
    expect(url).toContain("https://app.test/verify?token=");

    const token = new URL(sender.last!.text!.split("\n").pop()!.trim()).searchParams.get(
      "token",
    )!;
    const { user } = await auth.magicLink.verify(token);
    expect(user.email).toBe("m@b.com");
    expect(user.emailVerified).toBe(true);
  });

  it("rejects a tampered link token", async () => {
    const { auth } = makeAuth();
    const { url } = await auth.magicLink.sendLink({ email: "m@b.com" });
    const token = new URL(url).searchParams.get("token")!;
    const tampered = token.slice(0, -2) + (token.endsWith("aa") ? "bb" : "aa");
    await expect(auth.magicLink.verify(tampered)).rejects.toBeInstanceOf(
      TokenInvalidError,
    );
  });

  it("magic link is single-use", async () => {
    const { auth } = makeAuth();
    const { url } = await auth.magicLink.sendLink({ email: "m@b.com" });
    const token = new URL(url).searchParams.get("token")!;
    await auth.magicLink.verify(token);
    await expect(auth.magicLink.verify(token)).rejects.toThrow();
  });
});

describe("Radon SDK — email/password flow", () => {
  let ctx: ReturnType<typeof makeAuth>;
  beforeEach(() => {
    ctx = makeAuth();
  });

  it("signs up and logs in", async () => {
    const { user } = await ctx.auth.emailPassword.signup({
      email: "P@b.com",
      password: "hunter2hunter",
    });
    expect(user.email).toBe("p@b.com");
    // Password hash must never leak on the returned user.
    expect(JSON.stringify(user)).not.toContain("$2");
    expect(user.metadata).not.toHaveProperty("__radon");

    const login = await ctx.auth.emailPassword.login({
      email: "p@b.com",
      password: "hunter2hunter",
    });
    expect(login.user.id).toBe(user.id);
  });

  it("rejects a wrong password with a uniform error", async () => {
    await ctx.auth.emailPassword.signup({ email: "p@b.com", password: "correcthorse" });
    await expect(
      ctx.auth.emailPassword.login({ email: "p@b.com", password: "wrongwrong" }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
  });

  it("rejects login for unknown email with the same error", async () => {
    await expect(
      ctx.auth.emailPassword.login({ email: "nobody@b.com", password: "whatever12" }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
  });

  it("prevents duplicate signup", async () => {
    await ctx.auth.emailPassword.signup({ email: "p@b.com", password: "correcthorse" });
    await expect(
      ctx.auth.emailPassword.signup({ email: "p@b.com", password: "anotherpass1" }),
    ).rejects.toBeInstanceOf(EmailExistsError);
  });

  it("enforces minimum password length", async () => {
    await expect(
      ctx.auth.emailPassword.signup({ email: "p@b.com", password: "short" }),
    ).rejects.toThrow();
  });

  it("resets a password end-to-end", async () => {
    await ctx.auth.emailPassword.signup({ email: "p@b.com", password: "originalpass1" });
    ctx.sender.reset();

    const { sent } = await ctx.auth.emailPassword.requestReset({ email: "p@b.com" });
    expect(sent).toBe(true);
    const token = new URL(
      ctx.sender.last!.text!.split("\n").pop()!.trim(),
    ).searchParams.get("token")!;

    await ctx.auth.emailPassword.setPassword({ token, newPassword: "brandnewpass1" });

    // Old password no longer works; new one does.
    await expect(
      ctx.auth.emailPassword.login({ email: "p@b.com", password: "originalpass1" }),
    ).rejects.toBeInstanceOf(InvalidCredentialsError);
    const login = await ctx.auth.emailPassword.login({
      email: "p@b.com",
      password: "brandnewpass1",
    });
    expect(login.user.email).toBe("p@b.com");
  });

  it("requestReset does not reveal unknown emails", async () => {
    const { sent } = await ctx.auth.emailPassword.requestReset({ email: "ghost@b.com" });
    expect(sent).toBe(false);
    expect(ctx.sender.sent).toHaveLength(0);
  });
});

describe("Radon SDK — sessions & config guards", () => {
  it("verifyToken round-trips and getSessionUser loads the user", async () => {
    const { auth } = makeAuth();
    const { user } = await auth.emailPassword.signup({
      email: "s@b.com",
      password: "sessionpass1",
    });
    const { token } = auth.createSessionToken(user.id, { claims: { role: "member" } });
    const claims = auth.verifyToken(token);
    expect(claims.sub).toBe(user.id);
    expect(claims.role).toBe("member");
    const loaded = await auth.getSessionUser(token);
    expect(loaded.id).toBe(user.id);
  });

  it("throws a clear error for an unconfigured provider", () => {
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
    });
    expect(() => auth.google).toThrow(ProviderNotConfiguredError);
    expect(() => auth.emailCode).toThrow(ProviderNotConfiguredError);
  });

  it("merges email/password and magic-link into one user by email", async () => {
    const { auth, sender } = makeAuth();
    await auth.emailPassword.signup({ email: "merge@b.com", password: "mergepass123" });
    sender.reset();
    const { url } = await auth.magicLink.sendLink({ email: "merge@b.com" });
    const token = new URL(url).searchParams.get("token")!;
    const { user, created } = await auth.magicLink.verify(token);
    expect(created).toBe(false); // merged onto the existing account
    const identities = await auth.adapter.listIdentities(user.id);
    const providers = identities.map((i) => i.provider).sort();
    expect(providers).toContain("password");
    expect(providers).toContain("email");
  });
});
