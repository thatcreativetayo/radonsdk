import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type {
  CreateOneTimeCodeData,
  CreateSessionData,
  CreateUserData,
  LinkIdentityData,
  RadonAdapter,
  UpdateOneTimeCodeData,
  UpdateUserData,
} from "../types/adapter.js";
import type {
  Metadata,
  RadonIdentity,
  RadonOneTimeCode,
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

/** Convenience factory. */
export function postgresAdapter(
  pool: Pool,
  options?: PostgresAdapterOptions,
): PostgresAdapter {
  return new PostgresAdapter(pool, options);
}
