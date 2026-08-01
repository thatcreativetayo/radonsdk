import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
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

export interface SupabaseAdapterOptions {
  /** Table-name prefix. Default "radon_". */
  tablePrefix?: string;
}

/**
 * Supabase adapter (@supabase/supabase-js).
 *
 * Uses the PostgREST query builder against tables in the consumer's Supabase
 * Postgres. Because PostgREST has no DDL, there is no `init()` — run the SQL in
 * the README (or a migration) to create the tables. Use a service-role client
 * on the server so row-level security does not block these operations.
 *
 * Timestamps are stored as ISO strings (`timestamptz`), metadata as `jsonb`,
 * ids as UUID text generated in-process.
 */
export class SupabaseAdapter implements RadonAdapter {
  private readonly db: SupabaseClient;
  private readonly t: {
    users: string;
    identities: string;
    codes: string;
    sessions: string;
  };

  constructor(client: SupabaseClient, options: SupabaseAdapterOptions = {}) {
    this.db = client;
    const p = options.tablePrefix ?? "radon_";
    this.t = {
      users: `${p}users`,
      identities: `${p}identities`,
      codes: `${p}codes`,
      sessions: `${p}sessions`,
    };
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const { data, error } = await this.db
      .from(this.t.users)
      .select("*")
      .eq("id", id)
      .maybeSingle();
    throwIf(error);
    return data ? rowToUser(data as UserRow) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const { data, error } = await this.db
      .from(this.t.users)
      .select("*")
      .ilike("email", email)
      .maybeSingle();
    throwIf(error);
    return data ? rowToUser(data as UserRow) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const { data: identity, error } = await this.db
      .from(this.t.identities)
      .select("user_id")
      .eq("provider", provider)
      .eq("provider_account_id", providerAccountId)
      .maybeSingle();
    throwIf(error);
    if (!identity) return null;
    return this.findUserById((identity as { user_id: string }).user_id);
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const row: UserRow = {
      id: randomUUID(),
      email: data.email ? data.email.toLowerCase() : null,
      email_verified: data.emailVerified,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const { error } = await this.db.from(this.t.users).insert(row);
    throwIf(error);
    return rowToUser(row);
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const update: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.email !== undefined) {
      update.email = patch.email ? patch.email.toLowerCase() : null;
    }
    if (patch.emailVerified !== undefined) update.email_verified = patch.emailVerified;
    if (patch.metadata !== undefined) update.metadata = patch.metadata;
    const { data, error } = await this.db
      .from(this.t.users)
      .update(update)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    throwIf(error);
    if (!data) throw new Error(`user ${id} not found`);
    return rowToUser(data as UserRow);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const row: IdentityRow = {
      id: randomUUID(),
      user_id: data.userId,
      provider: data.provider,
      provider_account_id: data.providerAccountId,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.identities).insert(row);
    throwIf(error);
    return rowToIdentity(row);
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const { data, error } = await this.db
      .from(this.t.identities)
      .select("*")
      .eq("user_id", userId);
    throwIf(error);
    return (data as IdentityRow[] | null ?? []).map(rowToIdentity);
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const row: CodeRow = {
      id: randomUUID(),
      identifier: data.identifier,
      code_hash: data.codeHash,
      purpose: data.purpose,
      expires_at: data.expiresAt.toISOString(),
      attempts: 0,
      consumed_at: null,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: data.createdAt.toISOString(),
    };
    const { error } = await this.db.from(this.t.codes).insert(row);
    throwIf(error);
    return rowToCode(row);
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    const { data, error } = await this.db
      .from(this.t.codes)
      .select("*")
      .eq("identifier", identifier)
      .eq("purpose", purpose)
      .is("consumed_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    throwIf(error);
    return data ? rowToCode(data as CodeRow) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const update: Record<string, unknown> = {};
    if (patch.attempts !== undefined) update.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) {
      update.consumed_at = patch.consumedAt ? patch.consumedAt.toISOString() : null;
    }
    if (Object.keys(update).length === 0) {
      const { data, error } = await this.db
        .from(this.t.codes)
        .select("*")
        .eq("id", id)
        .maybeSingle();
      throwIf(error);
      return data ? rowToCode(data as CodeRow) : null;
    }
    const { data, error } = await this.db
      .from(this.t.codes)
      .update(update)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    throwIf(error);
    return data ? rowToCode(data as CodeRow) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    const { error } = await this.db
      .from(this.t.codes)
      .update({ consumed_at: new Date().toISOString() })
      .eq("identifier", identifier)
      .eq("purpose", purpose)
      .is("consumed_at", null);
    throwIf(error);
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    const { count, error } = await this.db
      .from(this.t.codes)
      .select("*", { count: "exact", head: true })
      .eq("identifier", identifier)
      .eq("purpose", purpose)
      .gte("created_at", since.toISOString());
    throwIf(error);
    return count ?? 0;
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const { data, error } = await this.db
      .from(this.t.codes)
      .delete()
      .lt("expires_at", now.toISOString())
      .select("id");
    throwIf(error);
    return (data as unknown[] | null)?.length ?? 0;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const row: SessionRow = {
      id: randomUUID(),
      user_id: data.userId,
      token_hash: data.tokenHash,
      expires_at: data.expiresAt.toISOString(),
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.sessions).insert(row);
    throwIf(error);
    return rowToSession(row);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    const { data, error } = await this.db
      .from(this.t.sessions)
      .select("*")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    throwIf(error);
    return data ? rowToSession(data as SessionRow) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.sessions)
      .delete()
      .eq("token_hash", tokenHash);
    throwIf(error);
  }

  async deleteUserSessions(userId: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.sessions)
      .delete()
      .eq("user_id", userId);
    throwIf(error);
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const { data, error } = await this.db
      .from(this.t.sessions)
      .delete()
      .lt("expires_at", now.toISOString())
      .select("id");
    throwIf(error);
    return (data as unknown[] | null)?.length ?? 0;
  }
}

// ─── Row shapes (snake_case, matching the SQL schema) ─────────────────────
interface UserRow {
  id: string;
  email: string | null;
  email_verified: boolean;
  metadata: Metadata;
  created_at: string;
  updated_at: string;
}
interface IdentityRow {
  id: string;
  user_id: string;
  provider: string;
  provider_account_id: string;
  metadata: Metadata;
  created_at: string;
}
interface CodeRow {
  id: string;
  identifier: string;
  code_hash: string;
  purpose: string;
  expires_at: string;
  attempts: number;
  consumed_at: string | null;
  metadata: Metadata;
  created_at: string;
}
interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  metadata: Metadata;
  created_at: string;
}

function throwIf(error: { message: string } | null): void {
  if (error) throw new Error(`Supabase error: ${error.message}`);
}
function asMeta(value: unknown): Metadata {
  return value && typeof value === "object" ? (value as Metadata) : {};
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
export function supabaseAdapter(
  client: SupabaseClient,
  options?: SupabaseAdapterOptions,
): SupabaseAdapter {
  return new SupabaseAdapter(client, options);
}
