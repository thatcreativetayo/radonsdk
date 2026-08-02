import { beforeEach, describe, expect, it, vi } from "vitest";
import { Radon } from "../src/index.js";
import {
  ApiKeyInvalidError,
  RefreshTokenInvalidError,
  NotAuthorizedError,
  OrgError,
  UserNotFoundError,
} from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";
import { FakeSender } from "./helpers.js";

const SECRET = "prompt4-test-secret-value";
const ENC_KEY = "0".repeat(64); // 32 bytes hex

/** A licensed Radon with all prompt-4 pro features enabled. */
async function makeAuth(extra: Record<string, unknown> = {}) {
  const adapter = new MemoryAdapter();
  const sender = new FakeSender();
  const auth = new Radon({
    adapter,
    session: { secret: SECRET },
    appName: "TestApp",
    encryptionKey: ENC_KEY,
    licenseKey: "RDN-TEST-KEY0-0001",
    license: {
      appUrl: "https://app.test",
      fetch: vi.fn(async () =>
        new Response(JSON.stringify({ valid: true, plan: "pro" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ) as unknown as typeof fetch,
    },
    providers: {
      emailPassword: { sender },
      refresh: {},
      sessions: {},
      apiKeys: {},
      orgs: { sender, inviteUrl: "https://app.test/invite" },
      account: {},
      totp: {},
      ...(extra.providers as object),
    },
  });
  await auth.init();
  return { auth, adapter, sender };
}

async function makeUser(auth: Radon, email = "u@b.com") {
  const { user } = await auth.emailPassword.signup({ email, password: "password123" });
  return user;
}

describe("refresh tokens", () => {
  it("issues an access + refresh pair and refreshes with rotation", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);

    const pair = await auth.refresh.issue({ userId: user.id });
    expect(pair.accessToken).toBeTruthy();
    expect(pair.refreshToken).toBeTruthy();
    // Access token verifies and carries the family.
    const claims = auth.verifyToken(pair.accessToken);
    expect(claims.sub).toBe(user.id);
    expect(claims.fam).toBe(pair.familyId);

    // Refresh rotates: new tokens, same family.
    const next = await auth.refresh.refresh(pair.refreshToken);
    expect(next.refreshToken).not.toBe(pair.refreshToken);
    expect(next.familyId).toBe(pair.familyId);
  });

  it("detects reuse of a rotated refresh token and burns the family", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);
    const pair = await auth.refresh.issue({ userId: user.id });

    const next = await auth.refresh.refresh(pair.refreshToken);
    // Reusing the OLD (already-rotated) token is theft-like → revoke family.
    await expect(auth.refresh.refresh(pair.refreshToken)).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
    // The newly-minted token is now also dead (family revoked).
    await expect(auth.refresh.refresh(next.refreshToken)).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
  });

  it("rejects an unknown/garbage refresh token", async () => {
    const { auth } = await makeAuth();
    await expect(auth.refresh.refresh("nope")).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
  });

  it("revokes all refresh tokens for a user", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);
    const pair = await auth.refresh.issue({ userId: user.id });
    await auth.refresh.revokeAllForUser(user.id);
    await expect(auth.refresh.refresh(pair.refreshToken)).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
  });
});

describe("multi-device sessions", () => {
  it("lists active sessions with device metadata and flags the current one", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);

    const a = await auth.sessionsProvider.create({
      userId: user.id,
      device: { label: "Chrome on macOS", ip: "1.2.3.4" },
    });
    await auth.sessionsProvider.create({ userId: user.id, device: { label: "iPhone" } });

    const devices = await auth.sessionsProvider.listDevices(user.id, a.token);
    expect(devices).toHaveLength(2);
    const current = devices.find((d) => d.current);
    expect(current?.device.label).toBe("Chrome on macOS");
  });

  it("revokes a single device and revokes-all", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);
    const a = await auth.sessionsProvider.create({ userId: user.id });
    await auth.sessionsProvider.create({ userId: user.id });

    let devices = await auth.sessionsProvider.listDevices(user.id);
    expect(devices).toHaveLength(2);

    await auth.sessionsProvider.revokeDevice(devices[0]!.id);
    devices = await auth.sessionsProvider.listDevices(user.id);
    expect(devices).toHaveLength(1);

    await auth.sessionsProvider.revokeAll(user.id);
    devices = await auth.sessionsProvider.listDevices(user.id);
    expect(devices).toHaveLength(0);
    void a;
  });
});

describe("guest sessions + upgrade", () => {
  it("creates a guest and upgrades it, keeping the same user id and data", async () => {
    const { auth } = await makeAuth();
    const guest = await auth.sessionsProvider.createGuest({ metadata: { cart: ["item1"] } });
    expect(await auth.sessionsProvider.isGuest(guest.user.id)).toBe(true);
    expect(guest.user.metadata.cart).toEqual(["item1"]);

    const { user } = await auth.sessionsProvider.upgrade({
      userId: guest.user.id,
      provider: "email",
      providerAccountId: "claimed@b.com",
      email: "claimed@b.com",
      emailVerified: true,
    });
    // Same id → associated data preserved.
    expect(user.id).toBe(guest.user.id);
    expect(user.email).toBe("claimed@b.com");
    expect(user.metadata.cart).toEqual(["item1"]);
    expect(await auth.sessionsProvider.isGuest(user.id)).toBe(false);
  });
});

describe("impersonation", () => {
  it("mints a token for the target carrying actor/imp claims", async () => {
    const { auth } = await makeAuth();
    const admin = await makeUser(auth, "admin@b.com");
    const target = await makeUser(auth, "target@b.com");

    const { token } = await auth.sessionsProvider.impersonate(admin.id, target.id, {
      reason: "support ticket #42",
    });
    const claims = auth.verifyToken(token);
    expect(claims.sub).toBe(target.id);
    expect(claims.imp).toBe(true);
    expect(claims.act).toBe(admin.id);
  });

  it("throws for a non-existent target", async () => {
    const { auth } = await makeAuth();
    const admin = await makeUser(auth, "admin@b.com");
    await expect(auth.sessionsProvider.impersonate(admin.id, "ghost")).rejects.toBeInstanceOf(
      UserNotFoundError,
    );
  });
});

describe("API keys", () => {
  it("creates, verifies, lists, and revokes a key", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth);

    const { key, record } = await auth.apiKeys.create({
      userId: user.id,
      name: "CI token",
      scopes: ["read"],
    });
    expect(key).toMatch(/^rk_[0-9a-f]{8}_/);
    // The returned record never carries the hash.
    expect(JSON.stringify(record)).not.toContain("keyHash");

    const verified = await auth.apiKeys.verify(key);
    expect(verified.id).toBe(record.id);
    expect(verified.name).toBe("CI token");

    const list = await auth.apiKeys.list({ userId: user.id });
    expect(list).toHaveLength(1);

    await auth.apiKeys.revoke(record.id);
    await expect(auth.apiKeys.verify(key)).rejects.toBeInstanceOf(ApiKeyInvalidError);
  });

  it("rejects a garbage key", async () => {
    const { auth } = await makeAuth();
    await expect(auth.apiKeys.verify("rk_bad_bad")).rejects.toBeInstanceOf(ApiKeyInvalidError);
  });
});

describe("orgs / teams", () => {
  it("creates an org with an owner and lists members", async () => {
    const { auth } = await makeAuth();
    const owner = await makeUser(auth, "owner@b.com");
    const { org } = await auth.orgs.create({ name: "Acme Inc", ownerUserId: owner.id });
    expect(org.slug).toBe("acme-inc");
    expect(await auth.orgs.roleOf(org.id, owner.id)).toBe("owner");
    const members = await auth.orgs.listMembers(org.id);
    expect(members).toHaveLength(1);
  });

  it("invites a member by email, sends mail, and accepts", async () => {
    const { auth, sender } = await makeAuth();
    const owner = await makeUser(auth, "owner@b.com");
    const invitee = await makeUser(auth, "new@b.com");
    const { org } = await auth.orgs.create({ name: "Acme", ownerUserId: owner.id });

    sender.reset();
    const { token } = await auth.orgs.invite({
      orgId: org.id,
      email: "new@b.com",
      role: "member",
      invitedByUserId: owner.id,
    });
    expect(sender.sent).toHaveLength(1);
    expect(sender.last!.to).toBe("new@b.com");

    const membership = await auth.orgs.acceptInvite(token, invitee.id);
    expect(membership.role).toBe("member");
    expect(await auth.orgs.roleOf(org.id, invitee.id)).toBe("member");
  });

  it("blocks a non-admin from inviting", async () => {
    const { auth } = await makeAuth();
    const owner = await makeUser(auth, "owner@b.com");
    const member = await makeUser(auth, "member@b.com");
    const { org } = await auth.orgs.create({ name: "Acme", ownerUserId: owner.id });
    await auth.orgs.addMember(org.id, member.id, "member");

    await expect(
      auth.orgs.invite({ orgId: org.id, email: "x@b.com", invitedByUserId: member.id }),
    ).rejects.toBeInstanceOf(NotAuthorizedError);
  });

  it("refuses to remove the last owner", async () => {
    const { auth } = await makeAuth();
    const owner = await makeUser(auth, "owner@b.com");
    const { org } = await auth.orgs.create({ name: "Acme", ownerUserId: owner.id });
    await expect(auth.orgs.removeMember(org.id, owner.id)).rejects.toBeInstanceOf(OrgError);
  });
});

describe("account export + deletion (GDPR)", () => {
  it("exports all data for a user, sanitized of secrets", async () => {
    const { auth } = await makeAuth();
    const user = await makeUser(auth, "export@b.com");
    await auth.sessionsProvider.create({ userId: user.id });
    await auth.apiKeys.create({ userId: user.id, name: "k" });

    const data = await auth.account.exportData(user.id);
    expect(data.user?.email).toBe("export@b.com");
    expect(data.sessions.length).toBeGreaterThanOrEqual(1);
    expect(data.apiKeys?.length).toBe(1);
    // Password hash never leaks in the export.
    expect(JSON.stringify(data.user)).not.toContain("__radon");
  });

  it("deletes a user and cascades to sessions/keys", async () => {
    const { auth, adapter } = await makeAuth();
    const user = await makeUser(auth, "del@b.com");
    await auth.sessionsProvider.create({ userId: user.id });
    await auth.apiKeys.create({ userId: user.id, name: "k" });

    await auth.account.deleteUser(user.id);
    expect(await adapter.findUserById(user.id)).toBeNull();
    expect(await adapter.listUserSessions!(user.id)).toHaveLength(0);
    expect(await adapter.listApiKeys!({ userId: user.id })).toHaveLength(0);
    await expect(auth.account.exportData(user.id)).rejects.toBeInstanceOf(UserNotFoundError);
  });
});

describe("events", () => {
  it("fires user.created and login-adjacent lifecycle events", async () => {
    const { auth } = await makeAuth();
    const created: string[] = [];
    auth.on("user.created", ({ user }) => {
      created.push(user.email ?? user.id);
    });
    const apikeyEvents: string[] = [];
    auth.on("apikey.created", ({ apiKey }) => {
      apikeyEvents.push(apiKey.id);
    });

    const user = await makeUser(auth, "evt@b.com");
    await auth.apiKeys.create({ userId: user.id, name: "k" });

    // Give the fire-and-forget hydration a tick.
    await new Promise((r) => setTimeout(r, 10));
    expect(created).toContain("evt@b.com");
    expect(apikeyEvents).toHaveLength(1);
  });

  it("a throwing handler never breaks the flow", async () => {
    const { auth } = await makeAuth();
    auth.on("apikey.created", () => {
      throw new Error("handler boom");
    });
    const user = await makeUser(auth);
    // Should not throw despite the bad handler.
    const { record } = await auth.apiKeys.create({ userId: user.id, name: "k" });
    expect(record.id).toBeTruthy();
  });
});

describe("TOTP encryption at rest", () => {
  it("stores the TOTP secret encrypted (not plaintext) in metadata", async () => {
    const { auth, adapter } = await makeAuth();
    const user = await makeUser(auth, "totp@b.com");
    const { secret } = await auth.totp.beginEnrollment(user.id);

    const stored = await adapter.findUserById(user.id);
    const ns = stored!.metadata.__radon as { totp?: { pending?: string } };
    // The stored pending secret is AES-GCM ciphertext (v1.…), not the base32 secret.
    expect(ns.totp?.pending).toBeTruthy();
    expect(ns.totp?.pending).not.toBe(secret);
    expect(ns.totp?.pending).toMatch(/^v1\./);
  });

  it("refuses TOTP enrollment when no encryption key is configured", async () => {
    const adapter = new MemoryAdapter();
    const auth = new Radon({
      adapter,
      session: { secret: SECRET },
      licenseKey: "RDN-TEST-KEY0-0002",
      license: {
        appUrl: "https://app.test",
        fetch: vi.fn(async () =>
          new Response(JSON.stringify({ valid: true, plan: "pro" }), {
            headers: { "content-type": "application/json" },
          }),
        ) as unknown as typeof fetch,
      },
      providers: { emailPassword: { sender: new FakeSender() }, totp: {} },
      // no encryptionKey, and clear the env fallback for this test
      encryptionKey: undefined,
    });
    await auth.init();
    const { user } = await auth.emailPassword.signup({ email: "ne@b.com", password: "password123" });
    // With no key, enrollment must refuse rather than store plaintext.
    // (Only asserted when the env var is also absent.)
    if (!process.env.RADON_ENCRYPTION_KEY) {
      await expect(auth.totp.beginEnrollment(user.id)).rejects.toThrow();
    }
  });
});

describe("license gate still blocks these pro features", () => {
  it("throws LicenseRequired when accessing pro providers without init", async () => {
    const auth = new Radon({
      adapter: new MemoryAdapter(),
      session: { secret: SECRET },
      providers: { refresh: {}, apiKeys: {}, orgs: {}, sessions: {}, account: {} },
    });
    expect(() => auth.refresh).toThrow();
    expect(() => auth.apiKeys).toThrow();
    expect(() => auth.orgs).toThrow();
    expect(() => auth.sessionsProvider).toThrow();
    expect(() => auth.account).toThrow();
  });
});
