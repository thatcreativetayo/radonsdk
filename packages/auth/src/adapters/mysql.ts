import { randomUUID } from "node:crypto";
import type { Pool, RowDataPacket, ResultSetHeader } from "mysql2/promise";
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

export interface MysqlAdapterOptions {
  /** Table-name prefix. Default "radon_". */
  tablePrefix?: string;
}

/**
 * MySQL adapter (mysql2).
 *
 * Accepts a mysql2/promise Pool. Ids are UUIDs generated in-process. Metadata
 * uses the native `JSON` column type; timestamps use `DATETIME(3)` for
 * millisecond precision. The engine always supplies `createdAt`.
 *
 * Call `init()` once to create the tables.
 */
export class MysqlAdapter implements RadonAdapter {
  private readonly pool: Pool;
  private readonly p: string;

  constructor(pool: Pool, options: MysqlAdapterOptions = {}) {
    this.pool = pool;
    this.p = options.tablePrefix ?? "radon_";
  }

  async init(): Promise<void> {
    const p = this.p;
    // MySQL can't index a nullable TEXT uniquely with a partial predicate, so
    // email uniqueness is enforced with a generous prefix length on VARCHAR.
    const stmts = [
      `CREATE TABLE IF NOT EXISTS ${p}users (
        id VARCHAR(36) PRIMARY KEY,
        email VARCHAR(320),
        email_verified TINYINT(1) NOT NULL DEFAULT 0,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}users_email_idx (email)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}identities (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NOT NULL,
        provider VARCHAR(64) NOT NULL,
        provider_account_id VARCHAR(255) NOT NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}identities_provider_idx (provider, provider_account_id),
        KEY ${p}identities_user_idx (user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}codes (
        id VARCHAR(36) PRIMARY KEY,
        identifier VARCHAR(320) NOT NULL,
        code_hash VARCHAR(128) NOT NULL,
        purpose VARCHAR(64) NOT NULL,
        expires_at DATETIME(3) NOT NULL,
        attempts INT NOT NULL DEFAULT 0,
        consumed_at DATETIME(3) NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        KEY ${p}codes_lookup_idx (identifier, purpose, consumed_at, created_at)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}sessions (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NOT NULL,
        token_hash VARCHAR(128) NOT NULL,
        expires_at DATETIME(3) NOT NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}sessions_token_idx (token_hash),
        KEY ${p}sessions_user_idx (user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}refresh_tokens (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NOT NULL,
        token_hash VARCHAR(128) NOT NULL,
        family_id VARCHAR(36) NOT NULL,
        expires_at DATETIME(3) NOT NULL,
        used_at DATETIME(3) NULL,
        revoked_at DATETIME(3) NULL,
        device JSON NOT NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}refresh_tokens_token_idx (token_hash),
        KEY ${p}refresh_tokens_family_idx (family_id),
        KEY ${p}refresh_tokens_user_idx (user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}api_keys (
        id VARCHAR(36) PRIMARY KEY,
        user_id VARCHAR(36) NULL,
        org_id VARCHAR(36) NULL,
        prefix VARCHAR(64) NOT NULL,
        key_hash VARCHAR(128) NOT NULL,
        name VARCHAR(255) NOT NULL,
        scopes JSON NOT NULL,
        expires_at DATETIME(3) NULL,
        last_used_at DATETIME(3) NULL,
        revoked_at DATETIME(3) NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}api_keys_hash_idx (key_hash),
        KEY ${p}api_keys_user_idx (user_id),
        KEY ${p}api_keys_org_idx (org_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}orgs (
        id VARCHAR(36) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        slug VARCHAR(255) NOT NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}orgs_slug_idx (slug)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}org_members (
        id VARCHAR(36) PRIMARY KEY,
        org_id VARCHAR(36) NOT NULL,
        user_id VARCHAR(36) NOT NULL,
        role VARCHAR(32) NOT NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}org_members_org_user_idx (org_id, user_id),
        KEY ${p}org_members_user_idx (user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${p}org_invites (
        id VARCHAR(36) PRIMARY KEY,
        org_id VARCHAR(36) NOT NULL,
        email VARCHAR(320) NOT NULL,
        role VARCHAR(32) NOT NULL,
        token_hash VARCHAR(128) NOT NULL,
        invited_by_user_id VARCHAR(36) NULL,
        expires_at DATETIME(3) NOT NULL,
        accepted_at DATETIME(3) NULL,
        metadata JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        UNIQUE KEY ${p}org_invites_token_idx (token_hash),
        KEY ${p}org_invites_org_idx (org_id)
      )`,
    ];
    for (const sql of stmts) await this.pool.query(sql);
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const [rows] = await this.pool.query<UserRow[]>(
      `SELECT * FROM ${this.p}users WHERE id = ?`,
      [id],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const [rows] = await this.pool.query<UserRow[]>(
      `SELECT * FROM ${this.p}users WHERE email = ?`,
      [email],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const [rows] = await this.pool.query<UserRow[]>(
      `SELECT u.* FROM ${this.p}users u
       JOIN ${this.p}identities i ON i.user_id = u.id
       WHERE i.provider = ? AND i.provider_account_id = ?`,
      [provider, providerAccountId],
    );
    return rows[0] ? rowToUser(rows[0]) : null;
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}users (id, email, email_verified, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        id,
        data.email,
        data.emailVerified ? 1 : 0,
        JSON.stringify(data.metadata ?? {}),
        now,
        now,
      ],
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
    values.push(new Date());
    values.push(id);
    await this.pool.query(
      `UPDATE ${this.p}users SET ${sets.join(", ")} WHERE id = ?`,
      values,
    );
    const user = await this.findUserById(id);
    if (!user) throw new Error(`user ${id} not found`);
    return user;
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}identities (id, user_id, provider, provider_account_id, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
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
    const [rows] = await this.pool.query<IdentityRow[]>(
      `SELECT * FROM ${this.p}identities WHERE user_id = ?`,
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
       VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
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
    const [rows] = await this.pool.query<CodeRow[]>(
      `SELECT * FROM ${this.p}codes
       WHERE identifier = ? AND purpose = ? AND consumed_at IS NULL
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
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      values.push(patch.attempts);
    }
    if (patch.consumedAt !== undefined) {
      sets.push("consumed_at = ?");
      values.push(patch.consumedAt);
    }
    if (sets.length > 0) {
      values.push(id);
      await this.pool.query(
        `UPDATE ${this.p}codes SET ${sets.join(", ")} WHERE id = ?`,
        values,
      );
    }
    const [rows] = await this.pool.query<CodeRow[]>(
      `SELECT * FROM ${this.p}codes WHERE id = ?`,
      [id],
    );
    return rows[0] ? rowToCode(rows[0]) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}codes SET consumed_at = ?
       WHERE identifier = ? AND purpose = ? AND consumed_at IS NULL`,
      [new Date(), identifier, purpose],
    );
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    const [rows] = await this.pool.query<CountRow[]>(
      `SELECT COUNT(*) AS n FROM ${this.p}codes
       WHERE identifier = ? AND purpose = ? AND created_at >= ?`,
      [identifier, purpose, since],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const [res] = await this.pool.query<ResultSetHeader>(
      `DELETE FROM ${this.p}codes WHERE expires_at < ?`,
      [now],
    );
    return res.affectedRows;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const now = new Date();
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.p}sessions (id, user_id, token_hash, expires_at, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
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
    const [rows] = await this.pool.query<SessionRow[]>(
      `SELECT * FROM ${this.p}sessions WHERE token_hash = ?`,
      [tokenHash],
    );
    return rows[0] ? rowToSession(rows[0]) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE token_hash = ?`,
      [tokenHash],
    );
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE user_id = ?`,
      [userId],
    );
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const [res] = await this.pool.query<ResultSetHeader>(
      `DELETE FROM ${this.p}sessions WHERE expires_at < ?`,
      [now],
    );
    return res.affectedRows;
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const [rows] = await this.pool.query<SessionRow[]>(
      `SELECT * FROM ${this.p}sessions WHERE user_id = ?`,
      [userId],
    );
    return rows.map(rowToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE id = ?`,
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
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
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
    const [rows] = await this.pool.query<RefreshTokenRow[]>(
      `SELECT * FROM ${this.p}refresh_tokens WHERE token_hash = ?`,
      [tokenHash],
    );
    return rows[0] ? rowToRefreshToken(rows[0]) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET used_at = ? WHERE id = ?`,
      [usedAt, id],
    );
  }

  async revokeRefreshToken(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = ? WHERE id = ?`,
      [new Date(), id],
    );
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = ?
       WHERE family_id = ? AND revoked_at IS NULL`,
      [new Date(), familyId],
    );
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}refresh_tokens SET revoked_at = ?
       WHERE user_id = ? AND revoked_at IS NULL`,
      [new Date(), userId],
    );
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const [res] = await this.pool.query<ResultSetHeader>(
      `DELETE FROM ${this.p}refresh_tokens WHERE expires_at < ?`,
      [now],
    );
    return res.affectedRows;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}api_keys (id, user_id, org_id, prefix, key_hash, name, scopes, expires_at, last_used_at, revoked_at, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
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
    const [rows] = await this.pool.query<ApiKeyRow[]>(
      `SELECT * FROM ${this.p}api_keys WHERE key_hash = ?`,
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
    if (owner.userId != null) {
      clauses.push("user_id = ?");
      values.push(owner.userId);
    }
    if (owner.orgId != null) {
      clauses.push("org_id = ?");
      values.push(owner.orgId);
    }
    if (clauses.length === 0) return [];
    const [rows] = await this.pool.query<ApiKeyRow[]>(
      `SELECT * FROM ${this.p}api_keys WHERE ${clauses.join(" OR ")}`,
      values,
    );
    return rows.map(rowToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}api_keys SET last_used_at = ? WHERE id = ?`,
      [lastUsedAt, id],
    );
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}api_keys SET revoked_at = ? WHERE id = ?`,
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
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, data.name, data.slug, JSON.stringify(metadata), now, now],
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
    const [rows] = await this.pool.query<OrgRow[]>(
      `SELECT * FROM ${this.p}orgs WHERE id = ?`,
      [id],
    );
    return rows[0] ? rowToOrg(rows[0]) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const [rows] = await this.pool.query<OrgRow[]>(
      `SELECT * FROM ${this.p}orgs WHERE slug = ?`,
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
    if (patch.name !== undefined) {
      sets.push("name = ?");
      values.push(patch.name);
    }
    if (patch.metadata !== undefined) {
      sets.push("metadata = ?");
      values.push(JSON.stringify(patch.metadata));
    }
    sets.push("updated_at = ?");
    values.push(new Date());
    values.push(id);
    await this.pool.query(
      `UPDATE ${this.p}orgs SET ${sets.join(", ")} WHERE id = ?`,
      values,
    );
    const org = await this.findOrgById(id);
    if (!org) throw new Error(`org ${id} not found`);
    return org;
  }

  async deleteOrg(id: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_members WHERE org_id = ?`,
      [id],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}org_invites WHERE org_id = ?`,
      [id],
    );
    await this.pool.query(`DELETE FROM ${this.p}orgs WHERE id = ?`, [id]);
  }

  // ─── Org members ───────────────────────────────────────────────────────
  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}org_members (id, org_id, user_id, role, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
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
    const [rows] = await this.pool.query<MembershipRow[]>(
      `SELECT * FROM ${this.p}org_members WHERE org_id = ? AND user_id = ?`,
      [orgId, userId],
    );
    return rows[0] ? rowToMembership(rows[0]) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const [rows] = await this.pool.query<MembershipRow[]>(
      `SELECT * FROM ${this.p}org_members WHERE org_id = ?`,
      [orgId],
    );
    return rows.map(rowToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const [rows] = await this.pool.query<MembershipRow[]>(
      `SELECT * FROM ${this.p}org_members WHERE user_id = ?`,
      [userId],
    );
    return rows.map(rowToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    await this.pool.query(
      `UPDATE ${this.p}org_members SET role = ? WHERE org_id = ? AND user_id = ?`,
      [role, orgId, userId],
    );
    const membership = await this.findMembership(orgId, userId);
    if (!membership) throw new Error("membership not found");
    return membership;
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_members WHERE org_id = ? AND user_id = ?`,
      [orgId, userId],
    );
  }

  // ─── Org invites ───────────────────────────────────────────────────────
  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const now = new Date();
    const id = randomUUID();
    const metadata = data.metadata ?? {};
    await this.pool.query(
      `INSERT INTO ${this.p}org_invites (id, org_id, email, role, token_hash, invited_by_user_id, expires_at, accepted_at, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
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
    const [rows] = await this.pool.query<InviteRow[]>(
      `SELECT * FROM ${this.p}org_invites WHERE token_hash = ?`,
      [tokenHash],
    );
    return rows[0] ? rowToInvite(rows[0]) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.p}org_invites SET accepted_at = ? WHERE id = ?`,
      [acceptedAt, id],
    );
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const [rows] = await this.pool.query<InviteRow[]>(
      `SELECT * FROM ${this.p}org_invites WHERE org_id = ?`,
      [orgId],
    );
    return rows.map(rowToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${this.p}org_invites WHERE id = ?`,
      [id],
    );
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const [refreshRows] = await this.pool.query<RefreshTokenRow[]>(
      `SELECT * FROM ${this.p}refresh_tokens WHERE user_id = ?`,
      [userId],
    );
    const [apiKeyRows] = await this.pool.query<ApiKeyRow[]>(
      `SELECT * FROM ${this.p}api_keys WHERE user_id = ?`,
      [userId],
    );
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
    // Delete children first (cascade), then the user row.
    const user = await this.findUserById(userId);
    await this.pool.query(
      `DELETE FROM ${this.p}identities WHERE user_id = ?`,
      [userId],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}sessions WHERE user_id = ?`,
      [userId],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}refresh_tokens WHERE user_id = ?`,
      [userId],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}api_keys WHERE user_id = ?`,
      [userId],
    );
    await this.pool.query(
      `DELETE FROM ${this.p}org_members WHERE user_id = ?`,
      [userId],
    );
    // One-time codes are keyed by identifier (email/phone), not userId; leave
    // them to expire, but drop any that match the user's email.
    if (user?.email) {
      await this.pool.query(
        `DELETE FROM ${this.p}codes WHERE identifier = ?`,
        [user.email],
      );
    }
    await this.pool.query(`DELETE FROM ${this.p}users WHERE id = ?`, [userId]);
  }
}

// ─── Row types + mappers ──────────────────────────────────────────────────
interface UserRow extends RowDataPacket {
  id: string;
  email: string | null;
  email_verified: number;
  metadata: unknown;
  created_at: Date;
  updated_at: Date;
}
interface IdentityRow extends RowDataPacket {
  id: string;
  user_id: string;
  provider: string;
  provider_account_id: string;
  metadata: unknown;
  created_at: Date;
}
interface CodeRow extends RowDataPacket {
  id: string;
  identifier: string;
  code_hash: string;
  purpose: string;
  expires_at: Date;
  attempts: number;
  consumed_at: Date | null;
  metadata: unknown;
  created_at: Date;
}
interface SessionRow extends RowDataPacket {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  metadata: unknown;
  created_at: Date;
}
interface CountRow extends RowDataPacket {
  n: number;
}
interface RefreshTokenRow extends RowDataPacket {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  device: unknown;
  metadata: unknown;
  created_at: Date;
}
interface ApiKeyRow extends RowDataPacket {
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
  metadata: unknown;
  created_at: Date;
}
interface OrgRow extends RowDataPacket {
  id: string;
  name: string;
  slug: string;
  metadata: unknown;
  created_at: Date;
  updated_at: Date;
}
interface MembershipRow extends RowDataPacket {
  id: string;
  org_id: string;
  user_id: string;
  role: string;
  metadata: unknown;
  created_at: Date;
}
interface InviteRow extends RowDataPacket {
  id: string;
  org_id: string;
  email: string;
  role: string;
  token_hash: string;
  invited_by_user_id: string | null;
  expires_at: Date;
  accepted_at: Date | null;
  metadata: unknown;
  created_at: Date;
}

/** mysql2 may return JSON columns already parsed or as a string, depending on driver config. */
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

/** As `asMeta`, but for a `DeviceInfo` JSON column. */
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

/** As `asMeta`, but for a `string[]` JSON column (API-key scopes). */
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

function rowToUser(row: UserRow): RadonUser {
  return {
    id: row.id,
    email: row.email,
    emailVerified: !!row.email_verified,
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
    role: row.role as OrgRole,
    metadata: asMeta(row.metadata),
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
    acceptedAt: row.accepted_at ? new Date(row.accepted_at) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.created_at),
  };
}

/** Convenience factory. */
export function mysqlAdapter(
  pool: Pool,
  options?: MysqlAdapterOptions,
): MysqlAdapter {
  return new MysqlAdapter(pool, options);
}
