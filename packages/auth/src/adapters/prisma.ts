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

/**
 * Structural type for the subset of a generated Prisma delegate we use.
 * Declared locally so this adapter never imports `@prisma/client` (which is
 * generated per-project and may not exist at build time). Any real Prisma
 * client instance is assignable to this shape.
 */
interface PrismaDelegate<Row> {
  findUnique(args: { where: Record<string, unknown> }): Promise<Row | null>;
  findFirst(args: {
    where?: Record<string, unknown>;
    orderBy?: Record<string, unknown>;
  }): Promise<Row | null>;
  findMany(args: {
    where?: Record<string, unknown>;
    orderBy?: Record<string, unknown>;
  }): Promise<Row[]>;
  create(args: { data: Record<string, unknown> }): Promise<Row>;
  update(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<Row>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  deleteMany(args: {
    where: Record<string, unknown>;
  }): Promise<{ count: number }>;
  count(args: { where?: Record<string, unknown> }): Promise<number>;
}

/**
 * The shape of Prisma client Radon needs. The consumer passes their generated
 * `PrismaClient`, whose model delegates must be named `radonUser`,
 * `radonIdentity`, `radonOneTimeCode`, and `radonSession` (from models
 * `RadonUser` etc. in their schema). `$disconnect` is optional.
 *
 * ─── Required Prisma models ───────────────────────────────────────────────
 *
 * The consumer's schema must define these models (field names are load-bearing:
 * this adapter reads/writes them verbatim). Column types are guidance — pick the
 * concrete type your datasource supports (e.g. `Json` maps to `jsonb` on
 * Postgres, a string column on SQLite, an embedded document on MongoDB).
 *
 *   model RadonUser {
 *     id            String   @id
 *     email         String?
 *     emailVerified Boolean
 *     metadata      Json
 *     createdAt     DateTime
 *     updatedAt     DateTime
 *     @@index([email])
 *   }
 *
 *   model RadonIdentity {
 *     id                String   @id
 *     userId            String
 *     provider          String
 *     providerAccountId String
 *     metadata          Json
 *     createdAt         DateTime
 *     @@index([userId])
 *     @@unique([provider, providerAccountId])
 *   }
 *
 *   model RadonOneTimeCode {
 *     id         String    @id
 *     identifier String
 *     codeHash   String
 *     purpose    String
 *     expiresAt  DateTime
 *     attempts   Int
 *     consumedAt DateTime?
 *     metadata   Json
 *     createdAt  DateTime
 *     @@index([identifier, purpose])
 *     @@index([expiresAt])
 *   }
 *
 *   model RadonSession {
 *     id        String   @id
 *     userId    String
 *     tokenHash String   @unique
 *     expiresAt DateTime
 *     metadata  Json
 *     createdAt DateTime
 *     @@index([userId])
 *     @@index([expiresAt])
 *   }
 *
 *   // ── Pro models ──────────────────────────────────────────────────────
 *
 *   model RadonRefreshToken {
 *     id        String    @id
 *     userId    String
 *     tokenHash String    @unique
 *     familyId  String
 *     expiresAt DateTime
 *     usedAt    DateTime?
 *     revokedAt DateTime?
 *     device    Json
 *     metadata  Json
 *     createdAt DateTime
 *     @@index([userId])
 *     @@index([familyId])
 *     @@index([expiresAt])
 *   }
 *
 *   model RadonApiKey {
 *     id         String    @id
 *     userId     String?
 *     orgId      String?
 *     prefix     String
 *     keyHash    String    @unique
 *     name       String
 *     scopes     String[]
 *     expiresAt  DateTime?
 *     lastUsedAt DateTime?
 *     revokedAt  DateTime?
 *     metadata   Json
 *     createdAt  DateTime
 *     @@index([userId])
 *     @@index([orgId])
 *   }
 *
 *   model RadonOrg {
 *     id        String   @id
 *     name      String
 *     slug      String   @unique
 *     metadata  Json
 *     createdAt DateTime
 *     updatedAt DateTime
 *   }
 *
 *   model RadonOrgMembership {
 *     id        String   @id
 *     orgId     String
 *     userId    String
 *     role      String
 *     metadata  Json
 *     createdAt DateTime
 *     @@index([orgId])
 *     @@index([userId])
 *     @@unique([orgId, userId])
 *   }
 *
 *   model RadonOrgInvite {
 *     id              String    @id
 *     orgId           String
 *     email           String
 *     role            String
 *     tokenHash       String    @unique
 *     invitedByUserId String?
 *     expiresAt       DateTime
 *     acceptedAt      DateTime?
 *     metadata        Json
 *     createdAt       DateTime
 *     @@index([orgId])
 *   }
 *
 * On datasources without a native array type (e.g. SQLite), model `scopes` as a
 * `Json` column; this adapter passes the `string[]` straight through.
 */
export interface RadonPrismaClient {
  radonUser: PrismaDelegate<UserRow>;
  radonIdentity: PrismaDelegate<IdentityRow>;
  radonOneTimeCode: PrismaDelegate<CodeRow>;
  radonSession: PrismaDelegate<SessionRow>;
  radonRefreshToken: PrismaDelegate<RefreshTokenRow>;
  radonApiKey: PrismaDelegate<ApiKeyRow>;
  radonOrg: PrismaDelegate<OrgRow>;
  radonOrgMembership: PrismaDelegate<MembershipRow>;
  radonOrgInvite: PrismaDelegate<InviteRow>;
  $disconnect?: () => Promise<void>;
}

/**
 * Prisma adapter.
 *
 * Database-portable: it works with whatever datasource the consumer's Prisma
 * schema targets (Postgres, MySQL, SQLite, SQL Server, MongoDB). Because Prisma
 * owns the schema and migrations, this adapter has no `init()` — the consumer
 * runs `prisma migrate`. See the README for the required model definitions.
 *
 * Ids are UUIDs generated in-process for datasource-agnostic behavior.
 */
export class PrismaAdapter implements RadonAdapter {
  constructor(private readonly prisma: RadonPrismaClient) {}

  async close(): Promise<void> {
    await this.prisma.$disconnect?.();
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const row = await this.prisma.radonUser.findUnique({ where: { id } });
    return row ? rowToUser(row) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const row = await this.prisma.radonUser.findFirst({
      where: { email: email.toLowerCase() },
    });
    return row ? rowToUser(row) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const identity = await this.prisma.radonIdentity.findFirst({
      where: { provider, providerAccountId },
    });
    if (!identity) return null;
    return this.findUserById(identity.userId);
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const row = await this.prisma.radonUser.create({
      data: {
        id: randomUUID(),
        email: data.email ? data.email.toLowerCase() : null,
        emailVerified: data.emailVerified,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: now,
        updatedAt: now,
      },
    });
    return rowToUser(row);
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const data: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.email !== undefined) {
      data.email = patch.email ? patch.email.toLowerCase() : null;
    }
    if (patch.emailVerified !== undefined) data.emailVerified = patch.emailVerified;
    if (patch.metadata !== undefined) data.metadata = patch.metadata;
    const row = await this.prisma.radonUser.update({ where: { id }, data });
    return rowToUser(row);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const row = await this.prisma.radonIdentity.create({
      data: {
        id: randomUUID(),
        userId: data.userId,
        provider: data.provider,
        providerAccountId: data.providerAccountId,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToIdentity(row);
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const rows = await this.prisma.radonIdentity.findMany({ where: { userId } });
    return rows.map(rowToIdentity);
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const row = await this.prisma.radonOneTimeCode.create({
      data: {
        id: randomUUID(),
        identifier: data.identifier,
        codeHash: data.codeHash,
        purpose: data.purpose,
        expiresAt: data.expiresAt,
        attempts: 0,
        consumedAt: null,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: data.createdAt,
      },
    });
    return rowToCode(row);
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    const row = await this.prisma.radonOneTimeCode.findFirst({
      where: { identifier, purpose, consumedAt: null },
      orderBy: { createdAt: "desc" },
    });
    return row ? rowToCode(row) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const data: Record<string, unknown> = {};
    if (patch.attempts !== undefined) data.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) data.consumedAt = patch.consumedAt;
    try {
      const row = await this.prisma.radonOneTimeCode.update({
        where: { id },
        data,
      });
      return rowToCode(row);
    } catch {
      // Prisma throws if the record no longer exists; treat as null.
      return null;
    }
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    await this.prisma.radonOneTimeCode.updateMany({
      where: { identifier, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    return this.prisma.radonOneTimeCode.count({
      where: { identifier, purpose, createdAt: { gte: since } },
    });
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const res = await this.prisma.radonOneTimeCode.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return res.count;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const row = await this.prisma.radonSession.create({
      data: {
        id: randomUUID(),
        userId: data.userId,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToSession(row);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    const row = await this.prisma.radonSession.findUnique({
      where: { tokenHash },
    });
    return row ? rowToSession(row) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.prisma.radonSession.deleteMany({ where: { tokenHash } });
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.prisma.radonSession.deleteMany({ where: { userId } });
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const res = await this.prisma.radonSession.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return res.count;
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const rows = await this.prisma.radonSession.findMany({ where: { userId } });
    return rows.map(rowToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.prisma.radonSession.deleteMany({ where: { id: sessionId } });
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const row = await this.prisma.radonRefreshToken.create({
      data: {
        id: randomUUID(),
        userId: data.userId,
        tokenHash: data.tokenHash,
        familyId: data.familyId,
        expiresAt: data.expiresAt,
        usedAt: null,
        revokedAt: null,
        device: (data.device ?? {}) as DeviceInfo,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToRefreshToken(row);
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const row = await this.prisma.radonRefreshToken.findUnique({
      where: { tokenHash },
    });
    return row ? rowToRefreshToken(row) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    await this.prisma.radonRefreshToken.updateMany({
      where: { id },
      data: { usedAt },
    });
  }

  async revokeRefreshToken(id: string): Promise<void> {
    await this.prisma.radonRefreshToken.updateMany({
      where: { id },
      data: { revokedAt: new Date() },
    });
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.prisma.radonRefreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.prisma.radonRefreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const res = await this.prisma.radonRefreshToken.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return res.count;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const row = await this.prisma.radonApiKey.create({
      data: {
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
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToApiKey(row);
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const row = await this.prisma.radonApiKey.findUnique({ where: { keyHash } });
    return row ? rowToApiKey(row) : null;
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    const or: Record<string, unknown>[] = [];
    if (owner.userId != null) or.push({ userId: owner.userId });
    if (owner.orgId != null) or.push({ orgId: owner.orgId });
    // No owner filter → match nothing (mirrors the memory adapter).
    if (or.length === 0) return [];
    const rows = await this.prisma.radonApiKey.findMany({ where: { OR: or } });
    return rows.map(rowToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    await this.prisma.radonApiKey.updateMany({
      where: { id },
      data: { lastUsedAt },
    });
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.prisma.radonApiKey.updateMany({
      where: { id },
      data: { revokedAt: new Date() },
    });
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = new Date();
    const row = await this.prisma.radonOrg.create({
      data: {
        id: randomUUID(),
        name: data.name,
        slug: data.slug,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: now,
        updatedAt: now,
      },
    });
    return rowToOrg(row);
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const row = await this.prisma.radonOrg.findUnique({ where: { id } });
    return row ? rowToOrg(row) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const row = await this.prisma.radonOrg.findFirst({ where: { slug } });
    return row ? rowToOrg(row) : null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const data: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) data.name = patch.name;
    if (patch.metadata !== undefined) data.metadata = patch.metadata;
    const row = await this.prisma.radonOrg.update({ where: { id }, data });
    return rowToOrg(row);
  }

  async deleteOrg(id: string): Promise<void> {
    await this.prisma.radonOrgMembership.deleteMany({ where: { orgId: id } });
    await this.prisma.radonOrgInvite.deleteMany({ where: { orgId: id } });
    await this.prisma.radonOrg.deleteMany({ where: { id } });
  }

  // ─── Memberships ───────────────────────────────────────────────────────
  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const row = await this.prisma.radonOrgMembership.create({
      data: {
        id: randomUUID(),
        orgId: data.orgId,
        userId: data.userId,
        role: data.role,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToMembership(row);
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const row = await this.prisma.radonOrgMembership.findFirst({
      where: { orgId, userId },
    });
    return row ? rowToMembership(row) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const rows = await this.prisma.radonOrgMembership.findMany({
      where: { orgId },
    });
    return rows.map(rowToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const rows = await this.prisma.radonOrgMembership.findMany({
      where: { userId },
    });
    return rows.map(rowToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    const existing = await this.prisma.radonOrgMembership.findFirst({
      where: { orgId, userId },
    });
    if (!existing) throw new Error("membership not found");
    const row = await this.prisma.radonOrgMembership.update({
      where: { id: existing.id },
      data: { role },
    });
    return rowToMembership(row);
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    await this.prisma.radonOrgMembership.deleteMany({
      where: { orgId, userId },
    });
  }

  // ─── Invites ───────────────────────────────────────────────────────────
  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const row = await this.prisma.radonOrgInvite.create({
      data: {
        id: randomUUID(),
        orgId: data.orgId,
        email: data.email,
        role: data.role,
        tokenHash: data.tokenHash,
        invitedByUserId: data.invitedByUserId,
        expiresAt: data.expiresAt,
        acceptedAt: null,
        metadata: (data.metadata ?? {}) as Metadata,
        createdAt: new Date(),
      },
    });
    return rowToInvite(row);
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const row = await this.prisma.radonOrgInvite.findUnique({
      where: { tokenHash },
    });
    return row ? rowToInvite(row) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    await this.prisma.radonOrgInvite.updateMany({
      where: { id },
      data: { acceptedAt },
    });
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const rows = await this.prisma.radonOrgInvite.findMany({ where: { orgId } });
    return rows.map(rowToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    await this.prisma.radonOrgInvite.deleteMany({ where: { id } });
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const [userRow, identities, sessions, refreshRows, apiRows, membershipRows] =
      await Promise.all([
        this.prisma.radonUser.findUnique({ where: { id: userId } }),
        this.listIdentities(userId),
        this.listUserSessions(userId),
        this.prisma.radonRefreshToken.findMany({ where: { userId } }),
        this.prisma.radonApiKey.findMany({ where: { userId } }),
        this.listUserOrgs(userId),
      ]);
    return {
      user: userRow ? rowToUser(userRow) : null,
      identities,
      sessions,
      refreshTokens: refreshRows.map(rowToRefreshToken),
      apiKeys: apiRows.map(rowToApiKey),
      memberships: membershipRows,
    };
  }

  async deleteUser(userId: string): Promise<void> {
    // Look up the user first so we can also drop one-time codes keyed by their
    // email (codes are keyed by identifier, not userId).
    const user = await this.prisma.radonUser.findUnique({
      where: { id: userId },
    });
    // Delete children first (cascade), then the user row.
    await this.prisma.radonIdentity.deleteMany({ where: { userId } });
    await this.prisma.radonSession.deleteMany({ where: { userId } });
    await this.prisma.radonRefreshToken.deleteMany({ where: { userId } });
    await this.prisma.radonApiKey.deleteMany({ where: { userId } });
    await this.prisma.radonOrgMembership.deleteMany({ where: { userId } });
    if (user?.email) {
      await this.prisma.radonOneTimeCode.deleteMany({
        where: { identifier: user.email },
      });
    }
    await this.prisma.radonUser.deleteMany({ where: { id: userId } });
  }
}

// ─── Row shapes returned by Prisma delegates ──────────────────────────────
interface UserRow {
  id: string;
  email: string | null;
  emailVerified: boolean;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
}
interface IdentityRow {
  id: string;
  userId: string;
  provider: string;
  providerAccountId: string;
  metadata: unknown;
  createdAt: Date;
}
interface CodeRow {
  id: string;
  identifier: string;
  codeHash: string;
  purpose: string;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  metadata: unknown;
  createdAt: Date;
}
interface SessionRow {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  metadata: unknown;
  createdAt: Date;
}
interface RefreshTokenRow {
  id: string;
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  device: unknown;
  metadata: unknown;
  createdAt: Date;
}
interface ApiKeyRow {
  id: string;
  userId: string | null;
  orgId: string | null;
  prefix: string;
  keyHash: string;
  name: string;
  scopes: unknown;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  metadata: unknown;
  createdAt: Date;
}
interface OrgRow {
  id: string;
  name: string;
  slug: string;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
}
interface MembershipRow {
  id: string;
  orgId: string;
  userId: string;
  role: string;
  metadata: unknown;
  createdAt: Date;
}
interface InviteRow {
  id: string;
  orgId: string;
  email: string;
  role: string;
  tokenHash: string;
  invitedByUserId: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
  metadata: unknown;
  createdAt: Date;
}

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
    emailVerified: row.emailVerified,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}
function rowToIdentity(row: IdentityRow): RadonIdentity {
  return {
    id: row.id,
    userId: row.userId,
    provider: row.provider,
    providerAccountId: row.providerAccountId,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
function rowToCode(row: CodeRow): RadonOneTimeCode {
  return {
    id: row.id,
    identifier: row.identifier,
    codeHash: row.codeHash,
    purpose: row.purpose,
    expiresAt: new Date(row.expiresAt),
    attempts: row.attempts,
    consumedAt: row.consumedAt ? new Date(row.consumedAt) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
function rowToSession(row: SessionRow): RadonSession {
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    expiresAt: new Date(row.expiresAt),
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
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
function asScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((s) => String(s));
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((s) => String(s)) : [];
    } catch {
      return [];
    }
  }
  return [];
}
function rowToRefreshToken(row: RefreshTokenRow): RadonRefreshToken {
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    familyId: row.familyId,
    expiresAt: new Date(row.expiresAt),
    usedAt: row.usedAt ? new Date(row.usedAt) : null,
    revokedAt: row.revokedAt ? new Date(row.revokedAt) : null,
    device: asDevice(row.device),
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
function rowToApiKey(row: ApiKeyRow): RadonApiKey {
  return {
    id: row.id,
    userId: row.userId,
    orgId: row.orgId,
    prefix: row.prefix,
    keyHash: row.keyHash,
    name: row.name,
    scopes: asScopes(row.scopes),
    expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
    lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt) : null,
    revokedAt: row.revokedAt ? new Date(row.revokedAt) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
function rowToOrg(row: OrgRow): RadonOrg {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}
function rowToMembership(row: MembershipRow): RadonOrgMembership {
  return {
    id: row.id,
    orgId: row.orgId,
    userId: row.userId,
    role: row.role as OrgRole,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}
function rowToInvite(row: InviteRow): RadonOrgInvite {
  return {
    id: row.id,
    orgId: row.orgId,
    email: row.email,
    role: row.role as OrgRole,
    tokenHash: row.tokenHash,
    invitedByUserId: row.invitedByUserId,
    expiresAt: new Date(row.expiresAt),
    acceptedAt: row.acceptedAt ? new Date(row.acceptedAt) : null,
    metadata: asMeta(row.metadata),
    createdAt: new Date(row.createdAt),
  };
}

/** Convenience factory. */
export function prismaAdapter(prisma: RadonPrismaClient): PrismaAdapter {
  return new PrismaAdapter(prisma);
}
