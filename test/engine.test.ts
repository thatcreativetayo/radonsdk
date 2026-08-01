import { beforeEach, describe, expect, it } from "vitest";
import { RadonEngine } from "../src/index.js";
import {
  CodeExpiredError,
  CodeInvalidError,
  CodeNotFoundError,
  MaxAttemptsError,
  RateLimitError,
  SessionExpiredError,
  SessionNotFoundError,
} from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";

// The engine tests were written against the class formerly named `Radon`.
const Radon = RadonEngine;
type Radon = RadonEngine;

/** A controllable clock so tests never rely on wall-clock timing. */
function makeClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("issueCode / verifyCode", () => {
  let adapter: MemoryAdapter;
  let clock: ReturnType<typeof makeClock>;
  let radon: Radon;

  beforeEach(() => {
    adapter = new MemoryAdapter();
    clock = makeClock();
    radon = new Radon({ adapter, now: clock.now });
  });

  it("issues a 6-digit numeric code by default", async () => {
    const { code, identifier } = await radon.issueCode({ identifier: "a@b.com" });
    expect(code).toMatch(/^\d{6}$/);
    expect(identifier).toBe("a@b.com");
  });

  it("respects custom length and alphabet", async () => {
    const r = new Radon({
      adapter,
      now: clock.now,
      code: { length: 8, charset: "alphanumeric" },
    });
    const { code } = await r.issueCode({ identifier: "x@y.com" });
    expect(code).toHaveLength(8);
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
  });

  it("does not store the plaintext code", async () => {
    const { code } = await radon.issueCode({ identifier: "a@b.com" });
    const record = await adapter.findActiveOneTimeCode("a@b.com", "default");
    expect(record).not.toBeNull();
    expect(record!.codeHash).not.toBe(code);
    expect(record!.codeHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verifies a correct code and consumes it (single-use)", async () => {
    const { code } = await radon.issueCode({ identifier: "a@b.com" });
    const result = await radon.verifyCode({ identifier: "a@b.com", code });
    expect(result.identifier).toBe("a@b.com");

    // Second use fails — code was consumed.
    await expect(
      radon.verifyCode({ identifier: "a@b.com", code }),
    ).rejects.toBeInstanceOf(CodeNotFoundError);
  });

  it("returns metadata attached at issue time on successful verify", async () => {
    const { code } = await radon.issueCode({
      identifier: "a@b.com",
      metadata: { flow: "login" },
    });
    const result = await radon.verifyCode({ identifier: "a@b.com", code });
    expect(result.metadata).toEqual({ flow: "login" });
  });

  it("rejects an incorrect code and counts attempts", async () => {
    await radon.issueCode({ identifier: "a@b.com" });
    const err = await radon
      .verifyCode({ identifier: "a@b.com", code: "000000" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeInvalidError);
    expect((err as CodeInvalidError).attemptsRemaining).toBe(4);
  });

  it("locks the code after max attempts", async () => {
    await radon.issueCode({ identifier: "a@b.com" });
    for (let i = 0; i < 4; i++) {
      await radon
        .verifyCode({ identifier: "a@b.com", code: "000000" })
        .catch(() => {});
    }
    // 5th wrong attempt hits the lock.
    await expect(
      radon.verifyCode({ identifier: "a@b.com", code: "000000" }),
    ).rejects.toBeInstanceOf(MaxAttemptsError);
  });

  it("expires a code after its ttl", async () => {
    const { code } = await radon.issueCode({ identifier: "a@b.com" });
    clock.advance(10 * 60 * 1000 + 1);
    await expect(
      radon.verifyCode({ identifier: "a@b.com", code }),
    ).rejects.toBeInstanceOf(CodeExpiredError);
  });

  it("throws CodeNotFound when none was issued", async () => {
    await expect(
      radon.verifyCode({ identifier: "nobody@b.com", code: "123456" }),
    ).rejects.toBeInstanceOf(CodeNotFoundError);
  });

  it("invalidates the previous code when re-issuing", async () => {
    const first = await radon.issueCode({ identifier: "a@b.com" });
    // advance a little so the second code is strictly newer
    clock.advance(1000);
    const second = await radon.issueCode({ identifier: "a@b.com" });
    expect(first.code).not.toBe(second.code); // astronomically unlikely to collide

    // Old code no longer works: it was retired, so the only active record is
    // the new one, and the old plaintext mismatches it (does not reveal that a
    // prior code ever existed).
    await expect(
      radon.verifyCode({ identifier: "a@b.com", code: first.code }),
    ).rejects.toBeInstanceOf(CodeInvalidError);
    // New code works.
    const ok = await radon.verifyCode({ identifier: "a@b.com", code: second.code });
    expect(ok.identifier).toBe("a@b.com");
  });

  it("scopes codes by purpose", async () => {
    const login = await radon.issueCode({ identifier: "a@b.com", purpose: "login" });
    const verify = await radon.issueCode({ identifier: "a@b.com", purpose: "verify" });
    // Each purpose keeps its own active code.
    const okLogin = await radon.verifyCode({
      identifier: "a@b.com",
      code: login.code,
      purpose: "login",
    });
    expect(okLogin.purpose).toBe("login");
    const okVerify = await radon.verifyCode({
      identifier: "a@b.com",
      code: verify.code,
      purpose: "verify",
    });
    expect(okVerify.purpose).toBe("verify");
  });
});

describe("rate limiting", () => {
  it("blocks after maxPerWindow issuances and recovers after the window", async () => {
    const adapter = new MemoryAdapter();
    const clock = makeClock();
    const radon = new Radon({
      adapter,
      now: clock.now,
      rateLimit: { maxPerWindow: 3, windowMs: 600_000 },
    });

    await radon.issueCode({ identifier: "a@b.com" });
    await radon.issueCode({ identifier: "a@b.com" });
    await radon.issueCode({ identifier: "a@b.com" });
    await expect(radon.issueCode({ identifier: "a@b.com" })).rejects.toBeInstanceOf(
      RateLimitError,
    );

    // Slide past the window — count resets.
    clock.advance(600_001);
    const after = await radon.issueCode({ identifier: "a@b.com" });
    expect(after.code).toMatch(/^\d{6}$/);
  });

  it("rate-limits per identifier independently", async () => {
    const adapter = new MemoryAdapter();
    const clock = makeClock();
    const radon = new Radon({
      adapter,
      now: clock.now,
      rateLimit: { maxPerWindow: 1, windowMs: 600_000 },
    });
    await radon.issueCode({ identifier: "a@b.com" });
    // Different identifier is unaffected.
    const other = await radon.issueCode({ identifier: "c@d.com" });
    expect(other.identifier).toBe("c@d.com");
    // Same identifier is blocked.
    await expect(radon.issueCode({ identifier: "a@b.com" })).rejects.toBeInstanceOf(
      RateLimitError,
    );
  });
});

describe("resolveUser (merge-by-email)", () => {
  let adapter: MemoryAdapter;
  let radon: Radon;

  beforeEach(() => {
    adapter = new MemoryAdapter();
    radon = new Radon({ adapter });
  });

  it("creates a new user + identity on first sight", async () => {
    const res = await radon.resolveUser({
      email: "New@Example.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    expect(res.created).toBe(true);
    expect(res.linked).toBe(true);
    expect(res.merged).toBe(false);
    expect(res.user.email).toBe("new@example.com"); // normalized
    expect(res.user.emailVerified).toBe(true);
  });

  it("returns the same user when the same identity signs in again", async () => {
    const first = await radon.resolveUser({
      email: "a@b.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    const second = await radon.resolveUser({
      email: "a@b.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    expect(second.created).toBe(false);
    expect(second.linked).toBe(false);
    expect(second.user.id).toBe(first.user.id);
  });

  it("merges a new provider onto an existing user with the same verified email", async () => {
    const viaGoogle = await radon.resolveUser({
      email: "same@b.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    const viaGithub = await radon.resolveUser({
      email: "same@b.com",
      provider: "github",
      providerAccountId: "gh-9",
    });
    expect(viaGithub.merged).toBe(true);
    expect(viaGithub.linked).toBe(true);
    expect(viaGithub.created).toBe(false);
    expect(viaGithub.user.id).toBe(viaGoogle.user.id);

    // Both identities now resolve to the one user.
    const identities = await adapter.listIdentities(viaGoogle.user.id);
    expect(identities).toHaveLength(2);
  });

  it("does not merge when no verified email is present", async () => {
    const a = await radon.resolveUser({
      provider: "google",
      providerAccountId: "g-1",
    });
    const b = await radon.resolveUser({
      provider: "github",
      providerAccountId: "gh-1",
    });
    expect(a.user.id).not.toBe(b.user.id);
    expect(a.user.emailVerified).toBe(false);
  });

  it("does not merge on an unverified email", async () => {
    await radon.resolveUser({
      email: "x@b.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    const b = await radon.resolveUser({
      email: "x@b.com",
      emailVerified: false,
      provider: "github",
      providerAccountId: "gh-1",
    });
    // New user because the second email wasn't verified.
    expect(b.merged).toBe(false);
    expect(b.created).toBe(true);
  });

  it("promotes emailVerified when merging onto a previously-unverified user", async () => {
    // Seed an unverified user directly.
    const seeded = await adapter.createUser({
      email: "p@b.com",
      emailVerified: false,
      metadata: {},
    });
    const merged = await radon.resolveUser({
      email: "p@b.com",
      provider: "google",
      providerAccountId: "g-1",
    });
    expect(merged.user.id).toBe(seeded.id);
    expect(merged.user.emailVerified).toBe(true);
  });
});

describe("sessions", () => {
  let adapter: MemoryAdapter;
  let clock: ReturnType<typeof makeClock>;
  let radon: Radon;

  beforeEach(() => {
    adapter = new MemoryAdapter();
    clock = makeClock();
    radon = new Radon({ adapter, now: clock.now });
  });

  async function makeUser() {
    const { user } = await radon.resolveUser({
      email: "s@b.com",
      provider: "email",
      providerAccountId: "s@b.com",
    });
    return user;
  }

  it("creates and verifies a session, returning the token once", async () => {
    const user = await makeUser();
    const { token, session } = await radon.createSession({ userId: user.id });
    expect(token).toBeTruthy();
    expect(session.tokenHash).not.toBe(token);

    const verified = await radon.verifySession(token);
    expect(verified.user.id).toBe(user.id);
    expect(verified.session.id).toBe(session.id);
  });

  it("rejects an unknown token", async () => {
    await expect(radon.verifySession("nope")).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
  });

  it("expires sessions and deletes them lazily", async () => {
    const user = await makeUser();
    const { token } = await radon.createSession({ userId: user.id, ttlMs: 1000 });
    clock.advance(1001);
    await expect(radon.verifySession(token)).rejects.toBeInstanceOf(
      SessionExpiredError,
    );
    // Lazily deleted, so a second call is "not found".
    await expect(radon.verifySession(token)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
  });

  it("revokes a single session", async () => {
    const user = await makeUser();
    const { token } = await radon.createSession({ userId: user.id });
    await radon.revokeSession(token);
    await expect(radon.verifySession(token)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
  });

  it("revokes all sessions for a user", async () => {
    const user = await makeUser();
    const s1 = await radon.createSession({ userId: user.id });
    const s2 = await radon.createSession({ userId: user.id });
    await radon.revokeUserSessions(user.id);
    await expect(radon.verifySession(s1.token)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    await expect(radon.verifySession(s2.token)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
  });
});

describe("cleanup", () => {
  it("deletes expired codes and sessions", async () => {
    const adapter = new MemoryAdapter();
    const clock = makeClock();
    const radon = new Radon({ adapter, now: clock.now });

    const { user } = await radon.resolveUser({
      email: "c@b.com",
      provider: "email",
      providerAccountId: "c@b.com",
    });
    await radon.issueCode({ identifier: "c@b.com" });
    await radon.createSession({ userId: user.id, ttlMs: 1000 });

    clock.advance(24 * 60 * 60 * 1000); // a day later, everything is expired

    const result = await radon.cleanup();
    expect(result.codesDeleted).toBe(1);
    expect(result.sessionsDeleted).toBe(1);
  });
});
