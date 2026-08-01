import { randomUUID } from "node:crypto";
import type { Pool, RowDataPacket, ResultSetHeader } from "mysql2/promise";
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

/** Convenience factory. */
export function mysqlAdapter(
  pool: Pool,
  options?: MysqlAdapterOptions,
): MysqlAdapter {
  return new MysqlAdapter(pool, options);
}
