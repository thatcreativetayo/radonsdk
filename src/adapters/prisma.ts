import { randomUUID } from "node:crypto";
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
 */
export interface RadonPrismaClient {
  radonUser: PrismaDelegate<UserRow>;
  radonIdentity: PrismaDelegate<IdentityRow>;
  radonOneTimeCode: PrismaDelegate<CodeRow>;
  radonSession: PrismaDelegate<SessionRow>;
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

/** Convenience factory. */
export function prismaAdapter(prisma: RadonPrismaClient): PrismaAdapter {
  return new PrismaAdapter(prisma);
}
