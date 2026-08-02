import { randomUUID } from "node:crypto";
import type {
  CreateApiKeyData,
  CreateInviteData,
  CreateMembershipData,
  CreateOneTimeCodeData,
  CreateOrgData,
  CreateRefreshTokenData,
  CreateSessionData,
  CreateUserData,
  LinkIdentityData,
  RadonAdapter,
  UpdateOneTimeCodeData,
  UpdateUserData,
  UserDataExport,
} from "../types/adapter.js";
import type {
  Metadata,
  OrgRole,
  RadonApiKey,
  RadonIdentity,
  RadonOneTimeCode,
  RadonOrg,
  RadonOrgInvite,
  RadonOrgMembership,
  RadonRefreshToken,
  RadonSession,
  RadonUser,
} from "../types/entities.js";

/**
 * In-memory adapter.
 *
 * The reference implementation of `RadonAdapter`. It has no external
 * dependencies, so it doubles as (a) documentation of exactly what an adapter
 * must do and (b) the backing store for the engine's unit tests. Not for
 * production — all state lives in process memory and is lost on restart.
 */
export class MemoryAdapter implements RadonAdapter {
  private users = new Map<string, RadonUser>();
  private identities = new Map<string, RadonIdentity>();
  private codes = new Map<string, RadonOneTimeCode>();
  private sessions = new Map<string, RadonSession>();
  private refreshTokens = new Map<string, RadonRefreshToken>();
  private apiKeys = new Map<string, RadonApiKey>();
  private orgs = new Map<string, RadonOrg>();
  private memberships = new Map<string, RadonOrgMembership>();
  private invites = new Map<string, RadonOrgInvite>();

  /** Wipe all state. Handy between tests. */
  reset(): void {
    this.users.clear();
    this.identities.clear();
    this.codes.clear();
    this.sessions.clear();
    this.refreshTokens.clear();
    this.apiKeys.clear();
    this.orgs.clear();
    this.memberships.clear();
    this.invites.clear();
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const user = this.users.get(id);
    return user ? clone(user) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const needle = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email && user.email.toLowerCase() === needle) return clone(user);
    }
    return null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    for (const identity of this.identities.values()) {
      if (
        identity.provider === provider &&
        identity.providerAccountId === providerAccountId
      ) {
        const user = this.users.get(identity.userId);
        return user ? clone(user) : null;
      }
    }
    return null;
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const user: RadonUser = {
      id: randomUUID(),
      email: data.email,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, user);
    return clone(user);
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const user = this.users.get(id);
    if (!user) throw new Error(`user ${id} not found`);
    if (patch.email !== undefined) user.email = patch.email;
    if (patch.emailVerified !== undefined) user.emailVerified = patch.emailVerified;
    if (patch.metadata !== undefined) user.metadata = patch.metadata;
    user.updatedAt = new Date();
    return clone(user);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const identity: RadonIdentity = {
      id: randomUUID(),
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.identities.set(identity.id, identity);
    return clone(identity);
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const out: RadonIdentity[] = [];
    for (const identity of this.identities.values()) {
      if (identity.userId === userId) out.push(clone(identity));
    }
    return out;
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const code: RadonOneTimeCode = {
      id: randomUUID(),
      identifier: data.identifier,
      codeHash: data.codeHash,
      purpose: data.purpose,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      metadata: data.metadata ?? {},
      createdAt: data.createdAt,
    };
    this.codes.set(code.id, code);
    return clone(code);
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    let latest: RadonOneTimeCode | null = null;
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.consumedAt === null
      ) {
        if (!latest || code.createdAt.getTime() > latest.createdAt.getTime()) {
          latest = code;
        }
      }
    }
    return latest ? clone(latest) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const code = this.codes.get(id);
    if (!code) return null;
    if (patch.attempts !== undefined) code.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) code.consumedAt = patch.consumedAt;
    return clone(code);
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    const now = new Date();
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.consumedAt === null
      ) {
        code.consumedAt = now;
      }
    }
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    let count = 0;
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.createdAt.getTime() >= since.getTime()
      ) {
        count++;
      }
    }
    return count;
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    let deleted = 0;
    for (const [id, code] of this.codes) {
      if (code.expiresAt.getTime() < now.getTime()) {
        this.codes.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const session: RadonSession = {
      id: randomUUID(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return clone(session);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) return clone(session);
    }
    return null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.tokenHash === tokenHash) {
        this.sessions.delete(id);
        return;
      }
    }
  }

  async deleteUserSessions(userId: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.userId === userId) this.sessions.delete(id);
    }
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    let deleted = 0;
    for (const [id, session] of this.sessions) {
      if (session.expiresAt.getTime() < now.getTime()) {
        this.sessions.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const out: RadonSession[] = [];
    for (const s of this.sessions.values()) {
      if (s.userId === userId) out.push(clone(s));
    }
    return out;
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(data: CreateRefreshTokenData): Promise<RadonRefreshToken> {
    const token: RadonRefreshToken = {
      id: randomUUID(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      usedAt: null,
      revokedAt: null,
      device: data.device ?? {},
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.refreshTokens.set(token.id, token);
    return clone(token);
  }

  async findRefreshTokenByHash(tokenHash: string): Promise<RadonRefreshToken | null> {
    for (const t of this.refreshTokens.values()) {
      if (t.tokenHash === tokenHash) return clone(t);
    }
    return null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    const t = this.refreshTokens.get(id);
    if (t) t.usedAt = usedAt;
  }

  async revokeRefreshToken(id: string): Promise<void> {
    const t = this.refreshTokens.get(id);
    if (t) t.revokedAt = new Date();
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    const now = new Date();
    for (const t of this.refreshTokens.values()) {
      if (t.familyId === familyId && !t.revokedAt) t.revokedAt = now;
    }
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    const now = new Date();
    for (const t of this.refreshTokens.values()) {
      if (t.userId === userId && !t.revokedAt) t.revokedAt = now;
    }
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    let deleted = 0;
    for (const [id, t] of this.refreshTokens) {
      if (t.expiresAt.getTime() < now.getTime()) {
        this.refreshTokens.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const key: RadonApiKey = {
      id: randomUUID(),
      userId: data.userId,
      orgId: data.orgId,
      prefix: data.prefix,
      keyHash: data.keyHash,
      name: data.name,
      scopes: data.scopes,
      expiresAt: data.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.apiKeys.set(key.id, key);
    return clone(key);
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    for (const k of this.apiKeys.values()) {
      if (k.keyHash === keyHash) return clone(k);
    }
    return null;
  }

  async listApiKeys(owner: { userId?: string; orgId?: string }): Promise<RadonApiKey[]> {
    const out: RadonApiKey[] = [];
    for (const k of this.apiKeys.values()) {
      if (
        (owner.userId != null && k.userId === owner.userId) ||
        (owner.orgId != null && k.orgId === owner.orgId)
      ) {
        out.push(clone(k));
      }
    }
    return out;
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    const k = this.apiKeys.get(id);
    if (k) k.lastUsedAt = lastUsedAt;
  }

  async revokeApiKey(id: string): Promise<void> {
    const k = this.apiKeys.get(id);
    if (k) k.revokedAt = new Date();
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = new Date();
    const org: RadonOrg = {
      id: randomUUID(),
      name: data.name,
      slug: data.slug,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.orgs.set(org.id, org);
    return clone(org);
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const org = this.orgs.get(id);
    return org ? clone(org) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    for (const org of this.orgs.values()) {
      if (org.slug === slug) return clone(org);
    }
    return null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const org = this.orgs.get(id);
    if (!org) throw new Error(`org ${id} not found`);
    if (patch.name !== undefined) org.name = patch.name;
    if (patch.metadata !== undefined) org.metadata = patch.metadata;
    org.updatedAt = new Date();
    return clone(org);
  }

  async deleteOrg(id: string): Promise<void> {
    this.orgs.delete(id);
    for (const [mid, m] of this.memberships) {
      if (m.orgId === id) this.memberships.delete(mid);
    }
    for (const [iid, inv] of this.invites) {
      if (inv.orgId === id) this.invites.delete(iid);
    }
  }

  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const m: RadonOrgMembership = {
      id: randomUUID(),
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.memberships.set(m.id, m);
    return clone(m);
  }

  async findMembership(orgId: string, userId: string): Promise<RadonOrgMembership | null> {
    for (const m of this.memberships.values()) {
      if (m.orgId === orgId && m.userId === userId) return clone(m);
    }
    return null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const out: RadonOrgMembership[] = [];
    for (const m of this.memberships.values()) {
      if (m.orgId === orgId) out.push(clone(m));
    }
    return out;
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const out: RadonOrgMembership[] = [];
    for (const m of this.memberships.values()) {
      if (m.userId === userId) out.push(clone(m));
    }
    return out;
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    for (const m of this.memberships.values()) {
      if (m.orgId === orgId && m.userId === userId) {
        m.role = role;
        return clone(m);
      }
    }
    throw new Error("membership not found");
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    for (const [id, m] of this.memberships) {
      if (m.orgId === orgId && m.userId === userId) this.memberships.delete(id);
    }
  }

  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const invite: RadonOrgInvite = {
      id: randomUUID(),
      orgId: data.orgId,
      email: data.email,
      role: data.role,
      tokenHash: data.tokenHash,
      invitedByUserId: data.invitedByUserId,
      expiresAt: data.expiresAt,
      acceptedAt: null,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.invites.set(invite.id, invite);
    return clone(invite);
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    for (const inv of this.invites.values()) {
      if (inv.tokenHash === tokenHash) return clone(inv);
    }
    return null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    const inv = this.invites.get(id);
    if (inv) inv.acceptedAt = acceptedAt;
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const out: RadonOrgInvite[] = [];
    for (const inv of this.invites.values()) {
      if (inv.orgId === orgId) out.push(clone(inv));
    }
    return out;
  }

  async deleteInvite(id: string): Promise<void> {
    this.invites.delete(id);
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = this.users.get(userId);
    return {
      user: user ? clone(user) : null,
      identities: await this.listIdentities(userId),
      sessions: await this.listUserSessions(userId),
      refreshTokens: [...this.refreshTokens.values()]
        .filter((t) => t.userId === userId)
        .map(clone),
      apiKeys: [...this.apiKeys.values()]
        .filter((k) => k.userId === userId)
        .map(clone),
      memberships: await this.listUserOrgs(userId),
    };
  }

  async deleteUser(userId: string): Promise<void> {
    // Delete children first (cascade), then the user row.
    for (const [id, i] of this.identities) {
      if (i.userId === userId) this.identities.delete(id);
    }
    for (const [id, s] of this.sessions) {
      if (s.userId === userId) this.sessions.delete(id);
    }
    for (const [id, t] of this.refreshTokens) {
      if (t.userId === userId) this.refreshTokens.delete(id);
    }
    for (const [id, k] of this.apiKeys) {
      if (k.userId === userId) this.apiKeys.delete(id);
    }
    for (const [id, m] of this.memberships) {
      if (m.userId === userId) this.memberships.delete(id);
    }
    // One-time codes are keyed by identifier (email/phone), not userId; leave
    // them to expire, but drop any that match the user's email.
    const user = this.users.get(userId);
    if (user?.email) {
      for (const [id, c] of this.codes) {
        if (c.identifier === user.email) this.codes.delete(id);
      }
    }
    this.users.delete(userId);
  }
}

/** Deep clone so callers can't mutate internal state by reference. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Convenience factory. */
export function memoryAdapter(): MemoryAdapter {
  return new MemoryAdapter();
}
