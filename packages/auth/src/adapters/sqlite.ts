import { randomUUID } from "node:crypto";
import type DatabaseType from "better-sqlite3";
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
  DeviceInfo,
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

/** Minimal structural type for a better-sqlite3 Database instance. */
type Sqlite = DatabaseType.Database;

export interface SqliteAdapterOptions {
  /** Table-name prefix. Default "radon_". */
  tablePrefix?: string;
}

/**
 * SQLite adapter (better-sqlite3).
 *
 * Suited to local/small-scale deployments. Uses synchronous better-sqlite3
 * calls wrapped in async methods to satisfy the contract. Ids are UUIDs
 * generated in-process; timestamps are stored as epoch-millisecond integers,
 * and metadata as JSON text.
 *
 * Call `init()` (or `radon.init()`) once to create the tables.
 */
export class SqliteAdapter implements RadonAdapter {
  private readonly db: Sqlite;
  private readonly p: string;

  constructor(db: Sqlite, options: SqliteAdapterOptions = {}) {
    this.db = db;
    this.p = options.tablePrefix ?? "radon_";
  }

  async init(): Promise<void> {
    const p = this.p;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${p}users (
        id TEXT PRIMARY KEY,
        email TEXT,
        email_verified INTEGER NOT NULL DEFAULT 0,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ${p}users_email_idx
        ON ${p}users (email) WHERE email IS NOT NULL;

      CREATE TABLE IF NOT EXISTS ${p}identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_account_id TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ${p}identities_provider_idx
        ON ${p}identities (provider, provider_account_id);
      CREATE INDEX IF NOT EXISTS ${p}identities_user_idx
        ON ${p}identities (user_id);

      CREATE TABLE IF NOT EXISTS ${p}codes (
        id TEXT PRIMARY KEY,
        identifier TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        purpose TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        consumed_at INTEGER,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}codes_lookup_idx
        ON ${p}codes (identifier, purpose, consumed_at, created_at);

      CREATE TABLE IF NOT EXISTS ${p}sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}sessions_user_idx
        ON ${p}sessions (user_id);

      CREATE TABLE IF NOT EXISTS ${p}refresh_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        family_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        revoked_at INTEGER,
        device TEXT NOT NULL DEFAULT '{}',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}refresh_tokens_family_idx
        ON ${p}refresh_tokens (family_id);
      CREATE INDEX IF NOT EXISTS ${p}refresh_tokens_user_idx
        ON ${p}refresh_tokens (user_id);

      CREATE TABLE IF NOT EXISTS ${p}api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        org_id TEXT,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '[]',
        expires_at INTEGER,
        last_used_at INTEGER,
        revoked_at INTEGER,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}api_keys_user_idx
        ON ${p}api_keys (user_id);
      CREATE INDEX IF NOT EXISTS ${p}api_keys_org_idx
        ON ${p}api_keys (org_id);

      CREATE TABLE IF NOT EXISTS ${p}orgs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${p}org_members (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        UNIQUE(org_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS ${p}org_members_org_idx
        ON ${p}org_members (org_id);
      CREATE INDEX IF NOT EXISTS ${p}org_members_user_idx
        ON ${p}org_members (user_id);

      CREATE TABLE IF NOT EXISTS ${p}org_invites (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        invited_by_user_id TEXT,
        expires_at INTEGER NOT NULL,
        accepted_at INTEGER,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}org_invites_org_idx
        ON ${p}org_invites (org_id);
    `);
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}users WHERE id = ?`)
      .get(id) as UserRow | undefined;
    return row ? rowToUser(row) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}users WHERE email = ? COLLATE NOCASE`)
      .get(email) as UserRow | undefined;
    return row ? rowToUser(row) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const row = this.db
      .prepare(
        `SELECT u.* FROM ${this.p}users u
         JOIN ${this.p}identities i ON i.user_id = u.id
         WHERE i.provider = ? AND i.provider_account_id = ?`,
      )
      .get(provider, providerAccountId) as UserRow | undefined;
    return row ? rowToUser(row) : null;
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}users (id, email, email_verified, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.email,
        data.emailVerified ? 1 : 0,
        JSON.stringify(data.metadata ?? {}),
        now,
        now,
      );
    return {
      id,
      email: data.email,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.email !== undefined) {
      sets.push("email = ?");
      values.push(patch.email);
    }
    if (patch.emailVerified !== undefined) {
      sets.push("email_verified = ?");
      values.push(patch.emailVerified ? 1 : 0);
    }
    if (patch.metadata !== undefined) {
      sets.push("metadata = ?");
      values.push(JSON.stringify(patch.metadata));
    }
    sets.push("updated_at = ?");
    values.push(Date.now());
    values.push(id);
    this.db
      .prepare(`UPDATE ${this.p}users SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(values as never[]));
    const user = await this.findUserById(id);
    if (!user) throw new Error(`user ${id} not found`);
    return user;
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}identities (id, user_id, provider, provider_account_id, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.userId,
        data.provider,
        data.providerAccountId,
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
    };
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.p}identities WHERE user_id = ?`)
      .all(userId) as IdentityRow[];
    return rows.map(rowToIdentity);
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}codes (id, identifier, code_hash, purpose, expires_at, attempts, consumed_at, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        data.identifier,
        data.codeHash,
        data.purpose,
        data.expiresAt.getTime(),
        JSON.stringify(data.metadata ?? {}),
        data.createdAt.getTime(),
      );
    return {
      id,
      identifier: data.identifier,
      codeHash: data.codeHash,
      purpose: data.purpose,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      metadata: data.metadata ?? {},
      createdAt: data.createdAt,
    };
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM ${this.p}codes
         WHERE identifier = ? AND purpose = ? AND consumed_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(identifier, purpose) as CodeRow | undefined;
    return row ? rowToCode(row) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      values.push(patch.attempts);
    }
    if (patch.consumedAt !== undefined) {
      sets.push("consumed_at = ?");
      values.push(patch.consumedAt ? patch.consumedAt.getTime() : null);
    }
    if (sets.length > 0) {
      values.push(id);
      this.db
        .prepare(`UPDATE ${this.p}codes SET ${sets.join(", ")} WHERE id = ?`)
        .run(...(values as never[]));
    }
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}codes WHERE id = ?`)
      .get(id) as CodeRow | undefined;
    return row ? rowToCode(row) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE ${this.p}codes SET consumed_at = ?
         WHERE identifier = ? AND purpose = ? AND consumed_at IS NULL`,
      )
      .run(Date.now(), identifier, purpose);
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${this.p}codes
         WHERE identifier = ? AND purpose = ? AND created_at >= ?`,
      )
      .get(identifier, purpose, since.getTime()) as { n: number };
    return row.n;
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const info = this.db
      .prepare(`DELETE FROM ${this.p}codes WHERE expires_at < ?`)
      .run(now.getTime());
    return info.changes;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}sessions (id, user_id, token_hash, expires_at, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.userId,
        data.tokenHash,
        data.expiresAt.getTime(),
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
    };
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}sessions WHERE token_hash = ?`)
      .get(tokenHash) as SessionRow | undefined;
    return row ? rowToSession(row) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM ${this.p}sessions WHERE token_hash = ?`)
      .run(tokenHash);
  }

  async deleteUserSessions(userId: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM ${this.p}sessions WHERE user_id = ?`)
      .run(userId);
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const info = this.db
      .prepare(`DELETE FROM ${this.p}sessions WHERE expires_at < ?`)
      .run(now.getTime());
    return info.changes;
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.p}sessions WHERE user_id = ?`)
      .all(userId) as SessionRow[];
    return rows.map(rowToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM ${this.p}sessions WHERE id = ?`)
      .run(sessionId);
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const now = Date.now();
    const id = randomUUID();
    const device = data.device ?? {};
    this.db
      .prepare(
        `INSERT INTO ${this.p}refresh_tokens (id, user_id, token_hash, family_id, expires_at, used_at, revoked_at, device, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        data.userId,
        data.tokenHash,
        data.familyId,
        data.expiresAt.getTime(),
        JSON.stringify(device),
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
      userId: data.userId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      usedAt: null,
      revokedAt: null,
      device,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
    };
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}refresh_tokens WHERE token_hash = ?`)
      .get(tokenHash) as RefreshTokenRow | undefined;
    return row ? rowToRefreshToken(row) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    this.db
      .prepare(`UPDATE ${this.p}refresh_tokens SET used_at = ? WHERE id = ?`)
      .run(usedAt.getTime(), id);
  }

  async revokeRefreshToken(id: string): Promise<void> {
    this.db
      .prepare(`UPDATE ${this.p}refresh_tokens SET revoked_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE ${this.p}refresh_tokens SET revoked_at = ?
         WHERE family_id = ? AND revoked_at IS NULL`,
      )
      .run(Date.now(), familyId);
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE ${this.p}refresh_tokens SET revoked_at = ?
         WHERE user_id = ? AND revoked_at IS NULL`,
      )
      .run(Date.now(), userId);
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const info = this.db
      .prepare(`DELETE FROM ${this.p}refresh_tokens WHERE expires_at < ?`)
      .run(now.getTime());
    return info.changes;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}api_keys (id, user_id, org_id, prefix, key_hash, name, scopes, expires_at, last_used_at, revoked_at, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        data.userId,
        data.orgId,
        data.prefix,
        data.keyHash,
        data.name,
        JSON.stringify(data.scopes),
        data.expiresAt ? data.expiresAt.getTime() : null,
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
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
      createdAt: new Date(now),
    };
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}api_keys WHERE key_hash = ?`)
      .get(keyHash) as ApiKeyRow | undefined;
    return row ? rowToApiKey(row) : null;
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (owner.userId != null) {
      clauses.push("user_id = ?");
      values.push(owner.userId);
    }
    if (owner.orgId != null) {
      clauses.push("org_id = ?");
      values.push(owner.orgId);
    }
    if (clauses.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM ${this.p}api_keys WHERE ${clauses.join(" OR ")}`,
      )
      .all(...(values as never[])) as ApiKeyRow[];
    return rows.map(rowToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    this.db
      .prepare(`UPDATE ${this.p}api_keys SET last_used_at = ? WHERE id = ?`)
      .run(lastUsedAt.getTime(), id);
  }

  async revokeApiKey(id: string): Promise<void> {
    this.db
      .prepare(`UPDATE ${this.p}api_keys SET revoked_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}orgs (id, name, slug, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.name,
        data.slug,
        JSON.stringify(data.metadata ?? {}),
        now,
        now,
      );
    return {
      id,
      name: data.name,
      slug: data.slug,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}orgs WHERE id = ?`)
      .get(id) as OrgRow | undefined;
    return row ? rowToOrg(row) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}orgs WHERE slug = ?`)
      .get(slug) as OrgRow | undefined;
    return row ? rowToOrg(row) : null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push("name = ?");
      values.push(patch.name);
    }
    if (patch.metadata !== undefined) {
      sets.push("metadata = ?");
      values.push(JSON.stringify(patch.metadata));
    }
    sets.push("updated_at = ?");
    values.push(Date.now());
    values.push(id);
    this.db
      .prepare(`UPDATE ${this.p}orgs SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(values as never[]));
    const org = await this.findOrgById(id);
    if (!org) throw new Error(`org ${id} not found`);
    return org;
  }

  async deleteOrg(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM ${this.p}org_members WHERE org_id = ?`).run(id);
    this.db.prepare(`DELETE FROM ${this.p}org_invites WHERE org_id = ?`).run(id);
    this.db.prepare(`DELETE FROM ${this.p}orgs WHERE id = ?`).run(id);
  }

  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}org_members (id, org_id, user_id, role, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.orgId,
        data.userId,
        data.role,
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
    };
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM ${this.p}org_members WHERE org_id = ? AND user_id = ?`,
      )
      .get(orgId, userId) as MembershipRow | undefined;
    return row ? rowToMembership(row) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.p}org_members WHERE org_id = ?`)
      .all(orgId) as MembershipRow[];
    return rows.map(rowToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.p}org_members WHERE user_id = ?`)
      .all(userId) as MembershipRow[];
    return rows.map(rowToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    this.db
      .prepare(
        `UPDATE ${this.p}org_members SET role = ? WHERE org_id = ? AND user_id = ?`,
      )
      .run(role, orgId, userId);
    const membership = await this.findMembership(orgId, userId);
    if (!membership) throw new Error("membership not found");
    return membership;
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    this.db
      .prepare(
        `DELETE FROM ${this.p}org_members WHERE org_id = ? AND user_id = ?`,
      )
      .run(orgId, userId);
  }

  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO ${this.p}org_invites (id, org_id, email, role, token_hash, invited_by_user_id, expires_at, accepted_at, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        data.orgId,
        data.email,
        data.role,
        data.tokenHash,
        data.invitedByUserId,
        data.expiresAt.getTime(),
        JSON.stringify(data.metadata ?? {}),
        now,
      );
    return {
      id,
      orgId: data.orgId,
      email: data.email,
      role: data.role,
      tokenHash: data.tokenHash,
      invitedByUserId: data.invitedByUserId,
      expiresAt: data.expiresAt,
      acceptedAt: null,
      metadata: data.metadata ?? {},
      createdAt: new Date(now),
    };
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${this.p}org_invites WHERE token_hash = ?`)
      .get(tokenHash) as InviteRow | undefined;
    return row ? rowToInvite(row) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    this.db
      .prepare(`UPDATE ${this.p}org_invites SET accepted_at = ? WHERE id = ?`)
      .run(acceptedAt.getTime(), id);
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.p}org_invites WHERE org_id = ?`)
      .all(orgId) as InviteRow[];
    return rows.map(rowToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM ${this.p}org_invites WHERE id = ?`).run(id);
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const refreshRows = this.db
      .prepare(`SELECT * FROM ${this.p}refresh_tokens WHERE user_id = ?`)
      .all(userId) as RefreshTokenRow[];
    const apiKeyRows = this.db
      .prepare(`SELECT * FROM ${this.p}api_keys WHERE user_id = ?`)
      .all(userId) as ApiKeyRow[];
    return {
      user,
      identities: await this.listIdentities(userId),
      sessions: await this.listUserSessions(userId),
      refreshTokens: refreshRows.map(rowToRefreshToken),
      apiKeys: apiKeyRows.map(rowToApiKey),
      memberships: await this.listUserOrgs(userId),
    };
  }

  async deleteUser(userId: string): Promise<void> {
    const p = this.p;
    // Look up the user's email before deletion so we can drop matching codes.
    const user = this.db
      .prepare(`SELECT * FROM ${p}users WHERE id = ?`)
      .get(userId) as UserRow | undefined;
    // Delete children first (cascade), then the user row — atomically.
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM ${p}identities WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM ${p}sessions WHERE user_id = ?`).run(userId);
      this.db
        .prepare(`DELETE FROM ${p}refresh_tokens WHERE user_id = ?`)
        .run(userId);
      this.db.prepare(`DELETE FROM ${p}api_keys WHERE user_id = ?`).run(userId);
      this.db
        .prepare(`DELETE FROM ${p}org_members WHERE user_id = ?`)
        .run(userId);
      // One-time codes are keyed by identifier (email/phone), not userId; drop
      // any that match the user's email.
      if (user?.email != null) {
        this.db
          .prepare(`DELETE FROM ${p}codes WHERE identifier = ?`)
          .run(user.email);
      }
      this.db.prepare(`DELETE FROM ${p}users WHERE id = ?`).run(userId);
    })();
  }
}

// ─── Row types + mappers ──────────────────────────────────────────────────
interface UserRow {
  id: string;
  email: string | null;
  email_verified: number;
  metadata: string;
  created_at: number;
  updated_at: number;
}
interface IdentityRow {
  id: string;
  user_id: string;
  provider: string;
  provider_account_id: string;
  metadata: string;
  created_at: number;
}
interface CodeRow {
  id: string;
  identifier: string;
  code_hash: string;
  purpose: string;
  expires_at: number;
  attempts: number;
  consumed_at: number | null;
  metadata: string;
  created_at: number;
}
interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: number;
  metadata: string;
  created_at: number;
}
interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
  device: string;
  metadata: string;
  created_at: number;
}
interface ApiKeyRow {
  id: string;
  user_id: string | null;
  org_id: string | null;
  prefix: string;
  key_hash: string;
  name: string;
  scopes: string;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  metadata: string;
  created_at: number;
}
interface OrgRow {
  id: string;
  name: string;
  slug: string;
  metadata: string;
  created_at: number;
  updated_at: number;
}
interface MembershipRow {
  id: string;
  org_id: string;
  user_id: string;
  role: string;
  metadata: string;
  created_at: number;
}
interface InviteRow {
  id: string;
  org_id: string;
  email: string;
  role: string;
  token_hash: string;
  invited_by_user_id: string | null;
  expires_at: number;
  accepted_at: number | null;
  metadata: string;
  created_at: number;
}

function parseMeta(text: string): Metadata {
  try {
    return JSON.parse(text) as Metadata;
  } catch {
    return {};
  }
}

function parseJson(text: string): string[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

function parseDevice(text: string): DeviceInfo {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as DeviceInfo) : {};
  } catch {
    return {};
  }
}

function rowToUser(row: UserRow): RadonUser {
  return {
    id: row.id,
    email: row.email,
    emailVerified: !!row.email_verified,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}
function rowToIdentity(row: IdentityRow): RadonIdentity {
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToCode(row: CodeRow): RadonOneTimeCode {
  return {
    id: row.id,
    identifier: row.identifier,
    codeHash: row.code_hash,
    purpose: row.purpose,
    expiresAt: new Date(row.expires_at),
    attempts: row.attempts,
    consumedAt: row.consumed_at != null ? new Date(row.consumed_at) : null,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToSession(row: SessionRow): RadonSession {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: new Date(row.expires_at),
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToRefreshToken(row: RefreshTokenRow): RadonRefreshToken {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    familyId: row.family_id,
    expiresAt: new Date(row.expires_at),
    usedAt: row.used_at != null ? new Date(row.used_at) : null,
    revokedAt: row.revoked_at != null ? new Date(row.revoked_at) : null,
    device: parseDevice(row.device),
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToApiKey(row: ApiKeyRow): RadonApiKey {
  return {
    id: row.id,
    userId: row.user_id,
    orgId: row.org_id,
    prefix: row.prefix,
    keyHash: row.key_hash,
    name: row.name,
    scopes: parseJson(row.scopes),
    expiresAt: row.expires_at != null ? new Date(row.expires_at) : null,
    lastUsedAt: row.last_used_at != null ? new Date(row.last_used_at) : null,
    revokedAt: row.revoked_at != null ? new Date(row.revoked_at) : null,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToOrg(row: OrgRow): RadonOrg {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}
function rowToMembership(row: MembershipRow): RadonOrgMembership {
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role as OrgRole,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToInvite(row: InviteRow): RadonOrgInvite {
  return {
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    role: row.role as OrgRole,
    tokenHash: row.token_hash,
    invitedByUserId: row.invited_by_user_id,
    expiresAt: new Date(row.expires_at),
    acceptedAt: row.accepted_at != null ? new Date(row.accepted_at) : null,
    metadata: parseMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}

/** Convenience factory. */
export function sqliteAdapter(
  db: Sqlite,
  options?: SqliteAdapterOptions,
): SqliteAdapter {
  return new SqliteAdapter(db, options);
}
