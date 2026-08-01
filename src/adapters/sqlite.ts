import { randomUUID } from "node:crypto";
import type DatabaseType from "better-sqlite3";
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

function parseMeta(text: string): Metadata {
  try {
    return JSON.parse(text) as Metadata;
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

/** Convenience factory. */
export function sqliteAdapter(
  db: Sqlite,
  options?: SqliteAdapterOptions,
): SqliteAdapter {
  return new SqliteAdapter(db, options);
}
