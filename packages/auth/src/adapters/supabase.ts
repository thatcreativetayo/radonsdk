import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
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
 *
 * Run this SQL once (substituting the `radon_` prefix if you customised it) to
 * create the tables this adapter reads and writes. This mirrors the schema the
 * Postgres adapter's `init()` creates:
 *
 * ```sql
 * -- Core tables
 * create table if not exists radon_users (
 *   id text primary key,
 *   email text,
 *   email_verified boolean not null default false,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null,
 *   updated_at timestamptz not null
 * );
 * create unique index if not exists radon_users_email_idx
 *   on radon_users (lower(email)) where email is not null;
 *
 * create table if not exists radon_identities (
 *   id text primary key,
 *   user_id text not null,
 *   provider text not null,
 *   provider_account_id text not null,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create unique index if not exists radon_identities_provider_idx
 *   on radon_identities (provider, provider_account_id);
 * create index if not exists radon_identities_user_idx
 *   on radon_identities (user_id);
 *
 * create table if not exists radon_codes (
 *   id text primary key,
 *   identifier text not null,
 *   code_hash text not null,
 *   purpose text not null,
 *   expires_at timestamptz not null,
 *   attempts integer not null default 0,
 *   consumed_at timestamptz,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create index if not exists radon_codes_lookup_idx
 *   on radon_codes (identifier, purpose, consumed_at, created_at desc);
 *
 * create table if not exists radon_sessions (
 *   id text primary key,
 *   user_id text not null,
 *   token_hash text not null unique,
 *   expires_at timestamptz not null,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create index if not exists radon_sessions_user_idx
 *   on radon_sessions (user_id);
 *
 * -- Pro tables
 * create table if not exists radon_refresh_tokens (
 *   id text primary key,
 *   user_id text not null,
 *   token_hash text not null unique,
 *   family_id text not null,
 *   expires_at timestamptz not null,
 *   used_at timestamptz,
 *   revoked_at timestamptz,
 *   device jsonb not null default '{}'::jsonb,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create index if not exists radon_refresh_tokens_hash_idx
 *   on radon_refresh_tokens (token_hash);
 * create index if not exists radon_refresh_tokens_family_idx
 *   on radon_refresh_tokens (family_id);
 * create index if not exists radon_refresh_tokens_user_idx
 *   on radon_refresh_tokens (user_id);
 *
 * create table if not exists radon_api_keys (
 *   id text primary key,
 *   user_id text,
 *   org_id text,
 *   prefix text not null,
 *   key_hash text not null unique,
 *   name text not null,
 *   scopes jsonb not null default '[]'::jsonb,
 *   expires_at timestamptz,
 *   last_used_at timestamptz,
 *   revoked_at timestamptz,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create index if not exists radon_api_keys_hash_idx
 *   on radon_api_keys (key_hash);
 * create index if not exists radon_api_keys_user_idx
 *   on radon_api_keys (user_id);
 * create index if not exists radon_api_keys_org_idx
 *   on radon_api_keys (org_id);
 *
 * create table if not exists radon_orgs (
 *   id text primary key,
 *   name text not null,
 *   slug text not null unique,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null,
 *   updated_at timestamptz not null
 * );
 *
 * create table if not exists radon_org_members (
 *   id text primary key,
 *   org_id text not null,
 *   user_id text not null,
 *   role text not null,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null,
 *   unique (org_id, user_id)
 * );
 * create index if not exists radon_org_members_org_idx
 *   on radon_org_members (org_id);
 * create index if not exists radon_org_members_user_idx
 *   on radon_org_members (user_id);
 *
 * create table if not exists radon_org_invites (
 *   id text primary key,
 *   org_id text not null,
 *   email text not null,
 *   role text not null,
 *   token_hash text not null unique,
 *   invited_by_user_id text,
 *   expires_at timestamptz not null,
 *   accepted_at timestamptz,
 *   metadata jsonb not null default '{}'::jsonb,
 *   created_at timestamptz not null
 * );
 * create index if not exists radon_org_invites_hash_idx
 *   on radon_org_invites (token_hash);
 * create index if not exists radon_org_invites_org_idx
 *   on radon_org_invites (org_id);
 * ```
 */
export class SupabaseAdapter implements RadonAdapter {
  private readonly db: SupabaseClient;
  private readonly t: {
    users: string;
    identities: string;
    codes: string;
    sessions: string;
    refresh_tokens: string;
    api_keys: string;
    orgs: string;
    org_members: string;
    org_invites: string;
  };

  constructor(client: SupabaseClient, options: SupabaseAdapterOptions = {}) {
    this.db = client;
    const p = options.tablePrefix ?? "radon_";
    this.t = {
      users: `${p}users`,
      identities: `${p}identities`,
      codes: `${p}codes`,
      sessions: `${p}sessions`,
      refresh_tokens: `${p}refresh_tokens`,
      api_keys: `${p}api_keys`,
      orgs: `${p}orgs`,
      org_members: `${p}org_members`,
      org_invites: `${p}org_invites`,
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

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const { data, error } = await this.db
      .from(this.t.sessions)
      .select("*")
      .eq("user_id", userId);
    throwIf(error);
    return (data as SessionRow[] | null ?? []).map(rowToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.sessions)
      .delete()
      .eq("id", sessionId);
    throwIf(error);
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const row: RefreshTokenRow = {
      id: randomUUID(),
      user_id: data.userId,
      token_hash: data.tokenHash,
      family_id: data.familyId,
      expires_at: data.expiresAt.toISOString(),
      used_at: null,
      revoked_at: null,
      device: (data.device ?? {}) as DeviceInfo,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.refresh_tokens).insert(row);
    throwIf(error);
    return rowToRefreshToken(row);
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const { data, error } = await this.db
      .from(this.t.refresh_tokens)
      .select("*")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    throwIf(error);
    return data ? rowToRefreshToken(data as RefreshTokenRow) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    const { error } = await this.db
      .from(this.t.refresh_tokens)
      .update({ used_at: usedAt.toISOString() })
      .eq("id", id);
    throwIf(error);
  }

  async revokeRefreshToken(id: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.refresh_tokens)
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", id);
    throwIf(error);
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.refresh_tokens)
      .update({ revoked_at: new Date().toISOString() })
      .eq("family_id", familyId)
      .is("revoked_at", null);
    throwIf(error);
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.refresh_tokens)
      .update({ revoked_at: new Date().toISOString() })
      .eq("user_id", userId)
      .is("revoked_at", null);
    throwIf(error);
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const { data, error } = await this.db
      .from(this.t.refresh_tokens)
      .delete()
      .lt("expires_at", now.toISOString())
      .select("id");
    throwIf(error);
    return (data as unknown[] | null)?.length ?? 0;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const row: ApiKeyRow = {
      id: randomUUID(),
      user_id: data.userId,
      org_id: data.orgId,
      prefix: data.prefix,
      key_hash: data.keyHash,
      name: data.name,
      scopes: data.scopes,
      expires_at: data.expiresAt ? data.expiresAt.toISOString() : null,
      last_used_at: null,
      revoked_at: null,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.api_keys).insert(row);
    throwIf(error);
    return rowToApiKey(row);
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const { data, error } = await this.db
      .from(this.t.api_keys)
      .select("*")
      .eq("key_hash", keyHash)
      .maybeSingle();
    throwIf(error);
    return data ? rowToApiKey(data as ApiKeyRow) : null;
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    const filters: string[] = [];
    if (owner.userId != null) filters.push(`user_id.eq.${owner.userId}`);
    if (owner.orgId != null) filters.push(`org_id.eq.${owner.orgId}`);
    if (filters.length === 0) return [];
    const { data, error } = await this.db
      .from(this.t.api_keys)
      .select("*")
      .or(filters.join(","));
    throwIf(error);
    return (data as ApiKeyRow[] | null ?? []).map(rowToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    const { error } = await this.db
      .from(this.t.api_keys)
      .update({ last_used_at: lastUsedAt.toISOString() })
      .eq("id", id);
    throwIf(error);
  }

  async revokeApiKey(id: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.api_keys)
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", id);
    throwIf(error);
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = new Date();
    const row: OrgRow = {
      id: randomUUID(),
      name: data.name,
      slug: data.slug,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const { error } = await this.db.from(this.t.orgs).insert(row);
    throwIf(error);
    return rowToOrg(row);
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const { data, error } = await this.db
      .from(this.t.orgs)
      .select("*")
      .eq("id", id)
      .maybeSingle();
    throwIf(error);
    return data ? rowToOrg(data as OrgRow) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const { data, error } = await this.db
      .from(this.t.orgs)
      .select("*")
      .eq("slug", slug)
      .maybeSingle();
    throwIf(error);
    return data ? rowToOrg(data as OrgRow) : null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const update: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.metadata !== undefined) update.metadata = patch.metadata;
    const { data, error } = await this.db
      .from(this.t.orgs)
      .update(update)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    throwIf(error);
    if (!data) throw new Error(`org ${id} not found`);
    return rowToOrg(data as OrgRow);
  }

  async deleteOrg(id: string): Promise<void> {
    const members = await this.db
      .from(this.t.org_members)
      .delete()
      .eq("org_id", id);
    throwIf(members.error);
    const invites = await this.db
      .from(this.t.org_invites)
      .delete()
      .eq("org_id", id);
    throwIf(invites.error);
    const { error } = await this.db.from(this.t.orgs).delete().eq("id", id);
    throwIf(error);
  }

  // ─── Memberships ───────────────────────────────────────────────────────
  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const row: MembershipRow = {
      id: randomUUID(),
      org_id: data.orgId,
      user_id: data.userId,
      role: data.role,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.org_members).insert(row);
    throwIf(error);
    return rowToMembership(row);
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const { data, error } = await this.db
      .from(this.t.org_members)
      .select("*")
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .maybeSingle();
    throwIf(error);
    return data ? rowToMembership(data as MembershipRow) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const { data, error } = await this.db
      .from(this.t.org_members)
      .select("*")
      .eq("org_id", orgId);
    throwIf(error);
    return (data as MembershipRow[] | null ?? []).map(rowToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const { data, error } = await this.db
      .from(this.t.org_members)
      .select("*")
      .eq("user_id", userId);
    throwIf(error);
    return (data as MembershipRow[] | null ?? []).map(rowToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    const { data, error } = await this.db
      .from(this.t.org_members)
      .update({ role })
      .eq("org_id", orgId)
      .eq("user_id", userId)
      .select("*")
      .maybeSingle();
    throwIf(error);
    if (!data) throw new Error("membership not found");
    return rowToMembership(data as MembershipRow);
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.org_members)
      .delete()
      .eq("org_id", orgId)
      .eq("user_id", userId);
    throwIf(error);
  }

  // ─── Invites ───────────────────────────────────────────────────────────
  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const row: InviteRow = {
      id: randomUUID(),
      org_id: data.orgId,
      email: data.email,
      role: data.role,
      token_hash: data.tokenHash,
      invited_by_user_id: data.invitedByUserId,
      expires_at: data.expiresAt.toISOString(),
      accepted_at: null,
      metadata: (data.metadata ?? {}) as Metadata,
      created_at: new Date().toISOString(),
    };
    const { error } = await this.db.from(this.t.org_invites).insert(row);
    throwIf(error);
    return rowToInvite(row);
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const { data, error } = await this.db
      .from(this.t.org_invites)
      .select("*")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    throwIf(error);
    return data ? rowToInvite(data as InviteRow) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    const { error } = await this.db
      .from(this.t.org_invites)
      .update({ accepted_at: acceptedAt.toISOString() })
      .eq("id", id);
    throwIf(error);
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const { data, error } = await this.db
      .from(this.t.org_invites)
      .select("*")
      .eq("org_id", orgId);
    throwIf(error);
    return (data as InviteRow[] | null ?? []).map(rowToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    const { error } = await this.db
      .from(this.t.org_invites)
      .delete()
      .eq("id", id);
    throwIf(error);
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const [identities, sessions, refreshRes, apiKeyRes, memberships] =
      await Promise.all([
        this.listIdentities(userId),
        this.listUserSessions(userId),
        this.db
          .from(this.t.refresh_tokens)
          .select("*")
          .eq("user_id", userId),
        this.db.from(this.t.api_keys).select("*").eq("user_id", userId),
        this.listUserOrgs(userId),
      ]);
    throwIf(refreshRes.error);
    throwIf(apiKeyRes.error);
    return {
      user,
      identities,
      sessions,
      refreshTokens: (refreshRes.data as RefreshTokenRow[] | null ?? []).map(
        rowToRefreshToken,
      ),
      apiKeys: (apiKeyRes.data as ApiKeyRow[] | null ?? []).map(rowToApiKey),
      memberships,
    };
  }

  async deleteUser(userId: string): Promise<void> {
    // Fetch the user first so we can also drop codes keyed by their email.
    const user = await this.findUserById(userId);
    // Delete children first (cascade), then the user row. PostgREST has no
    // multi-table transaction, so these run sequentially.
    const identities = await this.db
      .from(this.t.identities)
      .delete()
      .eq("user_id", userId);
    throwIf(identities.error);
    const sessions = await this.db
      .from(this.t.sessions)
      .delete()
      .eq("user_id", userId);
    throwIf(sessions.error);
    const refreshTokens = await this.db
      .from(this.t.refresh_tokens)
      .delete()
      .eq("user_id", userId);
    throwIf(refreshTokens.error);
    const apiKeys = await this.db
      .from(this.t.api_keys)
      .delete()
      .eq("user_id", userId);
    throwIf(apiKeys.error);
    const members = await this.db
      .from(this.t.org_members)
      .delete()
      .eq("user_id", userId);
    throwIf(members.error);
    // One-time codes are keyed by identifier (email/phone), not userId; leave
    // them to expire, but drop any that match the user's email.
    if (user?.email) {
      const codes = await this.db
        .from(this.t.codes)
        .delete()
        .eq("identifier", user.email);
      throwIf(codes.error);
    }
    const { error } = await this.db
      .from(this.t.users)
      .delete()
      .eq("id", userId);
    throwIf(error);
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
interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  device: DeviceInfo;
  metadata: Metadata;
  created_at: string;
}
interface ApiKeyRow {
  id: string;
  user_id: string | null;
  org_id: string | null;
  prefix: string;
  key_hash: string;
  name: string;
  scopes: unknown;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  metadata: Metadata;
  created_at: string;
}
interface OrgRow {
  id: string;
  name: string;
  slug: string;
  metadata: Metadata;
  created_at: string;
  updated_at: string;
}
interface MembershipRow {
  id: string;
  org_id: string;
  user_id: string;
  role: OrgRole;
  metadata: Metadata;
  created_at: string;
}
interface InviteRow {
  id: string;
  org_id: string;
  email: string;
  role: OrgRole;
  token_hash: string;
  invited_by_user_id: string | null;
  expires_at: string;
  accepted_at: string | null;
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

/** PostgREST returns jsonb as a parsed object already; guard against string. */
function asDevice(value: unknown): DeviceInfo {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as DeviceInfo;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as DeviceInfo;
    } catch {
      return {};
    }
  }
  return {};
}

/** PostgREST returns jsonb arrays as parsed arrays already; guard against string. */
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
export function supabaseAdapter(
  client: SupabaseClient,
  options?: SupabaseAdapterOptions,
): SupabaseAdapter {
  return new SupabaseAdapter(client, options);
}
