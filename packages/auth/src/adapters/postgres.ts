import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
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

export interface PostgresAdapterOptions {
  /** Table-name prefix. Default "radon_". */
  tablePrefix?: string;
}

/**
 * PostgreSQL adapter (raw `pg`).
 *
 * Accepts a `pg` Pool. Ids are UUIDs generated in-process (no `uuid-ossp`
 * extension needed). Metadata is stored as `jsonb`, timestamps as
 * `timestamptz`. The engine always supplies `createdAt`, so this adapter never
 * relies on the database clock for security-relevant timestamps.
 *
 * Call `init()` once to create the tables.
 */
export class PostgresAdapter implements RadonAdapter {
  private readonly pool: Pool;
  private readonly p: string;

  constructor(pool: Pool, options: PostgresAdapterOptions = {}) {
    this.pool = pool;
    this.p = options.tablePrefix ?? "radon_";
  }

  async init(): Promise<void> {
    const p = this.p;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${p}users (
        id TEXT PRIMARY KEY,
        email TEXT,
        email_verified BOOLEAN NOT NULL DEFAULT FALSE,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ${p}users_email_idx
        ON ${p}users (lower(email)) WHERE email IS NOT NULL;

      CREATE TABLE IF NOT EXISTS ${p}identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_account_id TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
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
        expires_at TIMESTAMPTZ NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        consumed_at TIMESTAMPTZ,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}codes_lookup_idx
        ON ${p}codes (identifier, purpose, consumed_at, created_at DESC);

      CREATE TABLE IF NOT EXISTS ${p}sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}sessions_user_idx
        ON ${p}sessions (user_id);

      CREATE TABLE IF NOT EXISTS ${p}refresh_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        family_id TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        device JSONB NOT NULL DEFAULT '{}'::jsonb,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}refresh_tokens_hash_idx
        ON ${p}refresh_tokens (token_hash);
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
        scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
        expires_at TIMESTAMPTZ,
        last_used_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}api_keys_hash_idx
        ON ${p}api_keys (key_hash);
      CREATE INDEX IF NOT EXISTS ${p}api_keys_user_idx
        ON ${p}api_keys (user_id);
      CREATE INDEX IF NOT EXISTS ${p}api_keys_org_idx
        ON ${p}api_keys (org_id);

      CREATE TABLE IF NOT EXISTS ${p}orgs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${p}org_members (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL,
        UNIQUE (org_id, user_id)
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
        expires_at TIMESTAMPTZ NOT NULL,
        accepted_at TIMESTAMPTZ,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${p}org_invites_hash_idx
        ON ${p}org_invites (token_hash);
      CREATE INDEX IF NOT EXISTS ${p}org_invites_org_idx
        ON ${p}org_invites (org_id);
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT * FROM ${this.p}users WHERE id = $1`,
      [id],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT * FROM ${this.p}users WHERE lower(email) = lower($1)`,
      [email],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT u.* FROM ${this.p}users u
       JOIN ${this.p}identities i ON i.user_id = u.id
       WHERE i.provider = $1 AND i.provider_account_id = $2`,
      [provider, providerAccountId],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}users (id, email, email_verified, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [id, data.email, data.emailVerified, JSON.stringify(data.metadata ?? {}), now],
    );
    return {
      id,
      email: data.email,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (patch.email !== undefined) {
      sets.push(`email = $${i++}`);
      values.push(patch.email);
    }
    if (patch.emailVerified !== undefined) {
      sets.push(`email_verified = $${i++}`);
      values.push(patch.emailVerified);
    }
    if (patch.metadata !== undefined) {
      sets.push(`metadata = $${i++}`);
      values.push(JSON.stringify(patch.metadata));
    }
    sets.push(`updated_at = $${i++}`);
    values.push(new Date());
    values.push(id);
    const { rows } = await this.pool.query<UserRow>(
      `UPDATE ${this.p}users SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
      values,
    );
    if (!rows[0]) throw new Error(`user ${id} not found`);
    return rowToUser(rows[0]);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}identities (id, user_id, provider, provider_account_id, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        data.userId,
        data.provider,
        data.providerAccountId,
        JSON.stringify(data.metadata ?? {}),
        now,
      ],
    );
    return {
      id,
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const { rows } = await this.pool.query<IdentityRow>(
      `SELECT * FROM ${this.p}identities WHERE user_id = $1`,
      [userId],
    );
    return rows.map(rowToIdentity);
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}codes (id, identifier, code_hash, purpose, expires_at, attempts, consumed_at, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, 0, NULL, $6, $7)`,
      [
        id,
        data.identifier,
        data.codeHash,
        data.purpose,
        data.expiresAt,
        JSON.stringify(data.metadata ?? {}),
        data.createdAt,
      ],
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
    const { rows } = await this.pool.query<CodeRow>(
      `SELECT * FROM ${this.p}codes
       WHERE identifier = $1 AND purpose = $2 AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [identifier, purpose],
    );
    return rows[0] ? rowToCode(rows[0]) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (patch.attempts !== undefined) {
      sets.push(`attempts = $${i++}`);
      values.push(patch.attempts);
    }
    if (patch.consumedAt !== undefined) {
      sets.push(`consumed_at = $${i++}`);
      values.push(patch.consumedAt);
    }
    if (sets.length === 0) {
      const { rows } = await this.pool.query<CodeRow>(
        `SELECT * FROM ${this.p}codes WHERE id = $1`,
        [id],
      );
      return rows[0] ? rowToCode(rows[0]) : null;
    }
    values.push(id);
    const { rows } = await this.pool.query<CodeRow>(
      `UPDATE ${this.p}codes SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
      values,
    );
    return rows[0] ? rowToCode(rows[0]) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}codes SET consumed_at = $1
       WHERE identifier = $2 AND purpose = $3 AND consumed_at IS NULL`,
      [new Date(), identifier, purpose],
    );
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM ${this.p}codes
       WHERE identifier = $1 AND purpose = $2 AND created_at >= $3`,
      [identifier, purpose, since],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM ${this.p}codes WHERE expires_at < $1`,
      [now],
    );
    return res.rowCount ?? 0;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}sessions (id, user_id, token_hash, expires_at, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        data.userId,
        data.tokenHash,
        data.expiresAt,
        JSON.stringify(data.metadata ?? {}),
        now,
      ],
    );
    return {
      id,
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT * FROM ${this.p}sessions WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ? rowToSession(rows[0]) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE token_hash = $1`,
      [tokenHash],
    );
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE user_id = $1`,
      [userId],
    );
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE expires_at < $1`,
      [now],
    );
    return res.rowCount ?? 0;
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT * FROM ${this.p}sessions WHERE user_id = $1`,
      [userId],
    );
    return rows.map(rowToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE id = $1`,
      [sessionId],
    );
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const now = new Date();
    const id = randomUUID();
    const device = data.device ?? {};
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}refresh_tokens (id, user_id, token_hash, family_id, expires_at, used_at, revoked_at, device, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $7, $8)`,
      [
        id,
        data.userId,
        data.tokenHash,
        data.familyId,
        data.expiresAt,
        JSON.stringify(device),
        JSON.stringify(metadata),
        now,
      ],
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
      metadata,
      createdAt: now,
    };
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const { rows } = await this.pool.query<RefreshTokenRow>(
      `SELECT * FROM ${this.p}refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ? rowToRefreshToken(rows[0]) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET used_at = $1 WHERE id = $2`,
      [usedAt, id],
    );
  }

  async revokeRefreshToken(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = $1 WHERE id = $2`,
      [new Date(), id],
    );
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = $1
       WHERE family_id = $2 AND revoked_at IS NULL`,
      [new Date(), familyId],
    );
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = $1
       WHERE user_id = $2 AND revoked_at IS NULL`,
      [new Date(), userId],
    );
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM ${this.p}refresh_tokens WHERE expires_at < $1`,
      [now],
    );
    return res.rowCount ?? 0;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}api_keys (id, user_id, org_id, prefix, key_hash, name, scopes, expires_at, last_used_at, revoked_at, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9, $10)`,
      [
        id,
        data.userId,
        data.orgId,
        data.prefix,
        data.keyHash,
        data.name,
        JSON.stringify(data.scopes),
        data.expiresAt,
        JSON.stringify(metadata),
        now,
      ],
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
      metadata,
      createdAt: now,
    };
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const { rows } = await this.pool.query<ApiKeyRow>(
      `SELECT * FROM ${this.p}api_keys WHERE key_hash = $1`,
      [keyHash],
    );
    return rows[0] ? rowToApiKey(rows[0]) : null;
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (owner.userId != null) {
      clauses.push(`user_id = $${i++}`);
      values.push(owner.userId);
    }
    if (owner.orgId != null) {
      clauses.push(`org_id = $${i++}`);
      values.push(owner.orgId);
    }
    if (clauses.length === 0) return [];
    const { rows } = await this.pool.query<ApiKeyRow>(
      `SELECT * FROM ${this.p}api_keys WHERE ${clauses.join(" OR ")}`,
      values,
    );
    return rows.map(rowToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}api_keys SET last_used_at = $1 WHERE id = $2`,
      [lastUsedAt, id],
    );
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}api_keys SET revoked_at = $1 WHERE id = $2`,
      [new Date(), id],
    );
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}orgs (id, name, slug, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [id, data.name, data.slug, JSON.stringify(metadata), now],
    );
    return {
      id,
      name: data.name,
      slug: data.slug,
      metadata,
      createdAt: now,
      updatedAt: now,
    };
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const { rows } = await this.pool.query<OrgRow>(
      `SELECT * FROM ${this.p}orgs WHERE id = $1`,
      [id],
    );
    return rows[0] ? rowToOrg(rows[0]) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const { rows } = await this.pool.query<OrgRow>(
      `SELECT * FROM ${this.p}orgs WHERE slug = $1`,
      [slug],
    );
    return rows[0] ? rowToOrg(rows[0]) : null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (patch.name !== undefined) {
      sets.push(`name = $${i++}`);
      values.push(patch.name);
    }
    if (patch.metadata !== undefined) {
      sets.push(`metadata = $${i++}`);
      values.push(JSON.stringify(patch.metadata));
    }
    sets.push(`updated_at = $${i++}`);
    values.push(new Date());
    values.push(id);
    const { rows } = await this.pool.query<OrgRow>(
      `UPDATE ${this.p}orgs SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
      values,
    );
    if (!rows[0]) throw new Error(`org ${id} not found`);
    return rowToOrg(rows[0]);
  }

  async deleteOrg(id: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_members WHERE org_id = $1`,
      [id],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}org_invites WHERE org_id = $1`,
      [id],
    );
    await this.pool.query(`DELETE FROM ${this.p}orgs WHERE id = $1`, [id]);
  }

  // ─── Memberships ───────────────────────────────────────────────────────
  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}org_members (id, org_id, user_id, role, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, data.orgId, data.userId, data.role, JSON.stringify(metadata), now],
    );
    return {
      id,
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata,
      createdAt: now,
    };
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT * FROM ${this.p}org_members WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId],
    );
    return rows[0] ? rowToMembership(rows[0]) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT * FROM ${this.p}org_members WHERE org_id = $1`,
      [orgId],
    );
    return rows.map(rowToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const { rows } = await this.pool.query<MembershipRow>(
      `SELECT * FROM ${this.p}org_members WHERE user_id = $1`,
      [userId],
    );
    return rows.map(rowToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    const { rows } = await this.pool.query<MembershipRow>(
      `UPDATE ${this.p}org_members SET role = $1
       WHERE org_id = $2 AND user_id = $3 RETURNING *`,
      [role, orgId, userId],
    );
    if (!rows[0]) throw new Error("membership not found");
    return rowToMembership(rows[0]);
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_members WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId],
    );
  }

  // ─── Invites ───────────────────────────────────────────────────────────
  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}org_invites (id, org_id, email, role, token_hash, invited_by_user_id, expires_at, accepted_at, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9)`,
      [
        id,
        data.orgId,
        data.email,
        data.role,
        data.tokenHash,
        data.invitedByUserId,
        data.expiresAt,
        JSON.stringify(metadata),
        now,
      ],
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
      metadata,
      createdAt: now,
    };
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const { rows } = await this.pool.query<InviteRow>(
      `SELECT * FROM ${this.p}org_invites WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows[0] ? rowToInvite(rows[0]) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}org_invites SET accepted_at = $1 WHERE id = $2`,
      [acceptedAt, id],
    );
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const { rows } = await this.pool.query<InviteRow>(
      `SELECT * FROM ${this.p}org_invites WHERE org_id = $1`,
      [orgId],
    );
    return rows.map(rowToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_invites WHERE id = $1`,
      [id],
    );
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const [identities, sessions, refreshRows, apiKeyRows, memberships] =
      await Promise.all([
        this.listIdentities(userId),
        this.listUserSessions(userId),
        this.pool.query<RefreshTokenRow>(
          `SELECT * FROM ${this.p}refresh_tokens WHERE user_id = $1`,
          [userId],
        ),
        this.pool.query<ApiKeyRow>(
          `SELECT * FROM ${this.p}api_keys WHERE user_id = $1`,
          [userId],
        ),
        this.listUserOrgs(userId),
      ]);
    return {
      user,
      identities,
      sessions,
      refreshTokens: refreshRows.rows.map(rowToRefreshToken),
      apiKeys: apiKeyRows.rows.map(rowToApiKey),
      memberships,
    };
  }

  async deleteUser(userId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<UserRow>(
        `SELECT * FROM ${this.p}users WHERE id = $1`,
        [userId],
      );
      await client.query(
        `DELETE FROM ${this.p}identities WHERE user_id = $1`,
        [userId],
      );
      await client.query(
        `DELETE FROM ${this.p}sessions WHERE user_id = $1`,
        [userId],
      );
      await client.query(
        `DELETE FROM ${this.p}refresh_tokens WHERE user_id = $1`,
        [userId],
      );
      await client.query(
        `DELETE FROM ${this.p}api_keys WHERE user_id = $1`,
        [userId],
      );
      await client.query(
        `DELETE FROM ${this.p}org_members WHERE user_id = $1`,
        [userId],
      );
      // One-time codes are keyed by identifier (email/phone), not userId; leave
      // them to expire, but drop any that match the user's email.
      const email = rows[0]?.email;
      if (email) {
        await client.query(
          `DELETE FROM ${this.p}codes WHERE identifier = $1`,
          [email],
        );
      }
      await client.query(`DELETE FROM ${this.p}users WHERE id = $1`, [userId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

// ─── Row types + mappers ──────────────────────────────────────────────────
interface UserRow {
  id: string;
  email: string | null;
  email_verified: boolean;
  metadata: Metadata;
  created_at: Date;
  updated_at: Date;
}
interface IdentityRow {
  id: string;
  user_id: string;
  provider: string;
  provider_account_id: string;
  metadata: Metadata;
  created_at: Date;
}
interface CodeRow {
  id: string;
  identifier: string;
  code_hash: string;
  purpose: string;
  expires_at: Date;
  attempts: number;
  consumed_at: Date | null;
  metadata: Metadata;
  created_at: Date;
}
interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  metadata: Metadata;
  created_at: Date;
}
interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  device: DeviceInfo;
  metadata: Metadata;
  created_at: Date;
}
interface ApiKeyRow {
  id: string;
  user_id: string | null;
  org_id: string | null;
  prefix: string;
  key_hash: string;
  name: string;
  scopes: unknown;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  metadata: Metadata;
  created_at: Date;
}
interface OrgRow {
  id: string;
  name: string;
  slug: string;
  metadata: Metadata;
  created_at: Date;
  updated_at: Date;
}
interface MembershipRow {
  id: string;
  org_id: string;
  user_id: string;
  role: OrgRole;
  metadata: Metadata;
  created_at: Date;
}
interface InviteRow {
  id: string;
  org_id: string;
  email: string;
  role: OrgRole;
  token_hash: string;
  invited_by_user_id: string | null;
  expires_at: Date;
  accepted_at: Date | null;
  metadata: Metadata;
  created_at: Date;
}

/** pg returns jsonb as a parsed object already; guard against string just in case. */
function asMeta(value: unknown): Metadata {
  if (value && typeof value === "object") return value as Metadata;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as Metadata;
    } catch {
      return {};
    }
  }
  return {};
}

function rowToUser(row: UserRow): RadonUser {
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.email_verified,
    metadata: asMeta(row.metadata),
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
    metadata: asMeta(row.metadata),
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
    consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToSession(row: SessionRow): RadonSession {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: new Date(row.expires_at),
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}

/** pg returns jsonb as a parsed object already; guard against string just in case. */
function asDevice(value: unknown): DeviceInfo {
  if (value && typeof value === "object") return value as DeviceInfo;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as DeviceInfo;
    } catch {
      return {};
    }
  }
  return {};
}

/** pg returns jsonb arrays as parsed arrays already; guard against string. */
function asScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function rowToRefreshToken(row: RefreshTokenRow): RadonRefreshToken {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    familyId: row.family_id,
    expiresAt: new Date(row.expires_at),
    usedAt: row.used_at ? new Date(row.used_at) : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    device: asDevice(row.device),
    metadata: asMeta(row.metadata),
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
    scopes: asScopes(row.scopes),
    expiresAt: row.expires_at ? new Date(row.expires_at) : null,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToOrg(row: OrgRow): RadonOrg {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}
function rowToMembership(row: MembershipRow): RadonOrgMembership {
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    role: row.role,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}
function rowToInvite(row: InviteRow): RadonOrgInvite {
  return {
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    role: row.role,
    tokenHash: row.token_hash,
    invitedByUserId: row.invited_by_user_id,
    expiresAt: new Date(row.expires_at),
    acceptedAt: row.accepted_at ? new Date(row.accepted_at) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}

/** Convenience factory. */
export function postgresAdapter(
  pool: Pool,
  options?: PostgresAdapterOptions,
): PostgresAdapter {
  return new PostgresAdapter(pool, options);
}
