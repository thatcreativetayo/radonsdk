import { randomUUID } from "node:crypto";
import type { Connection } from "mongoose";
import mongoose from "mongoose";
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

export interface MongoAdapterOptions {
  /** Collection-name prefix. Default "radon_". */
  collectionPrefix?: string;
}

/**
 * Minimal structural view of the Mongoose surface this adapter uses.
 *
 * Mongoose's real generic `Schema`/`Model`/`Query` types are so large that
 * having `tsc` infer through them makes both `tsc --noEmit` and `.d.ts`
 * generation take minutes / exhaust memory. We accept a real
 * `mongoose.Connection` at the public boundary (good DX) but drive it through
 * these loose types internally, which erases the costly inference while keeping
 * the runtime behavior identical.
 */
interface MongoQuery {
  lean(): MongoQuery;
  sort(spec: Record<string, 1 | -1>): MongoQuery;
  exec(): Promise<unknown>;
}
interface MongoModel {
  init(): Promise<unknown>;
  findById(id: string): MongoQuery;
  findOne(filter: Record<string, unknown>): MongoQuery;
  find(filter: Record<string, unknown>): MongoQuery;
  create(doc: Record<string, unknown>): Promise<unknown>;
  findByIdAndUpdate(
    id: string,
    update: Record<string, unknown>,
    opts: Record<string, unknown>,
  ): MongoQuery;
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): { exec(): Promise<unknown> };
  countDocuments(filter: Record<string, unknown>): { exec(): Promise<number> };
  deleteMany(filter: Record<string, unknown>): {
    exec(): Promise<{ deletedCount?: number }>;
  };
  deleteOne(filter: Record<string, unknown>): { exec(): Promise<unknown> };
}
interface MongoConn {
  models: Record<string, MongoModel | undefined>;
  model(name: string, schema: unknown, collection?: string): MongoModel;
}

/** Loose Schema constructor — erases Mongoose's generic inference cost. */
const LooseSchema = mongoose.Schema as unknown as new (
  def: Record<string, unknown>,
  opts?: Record<string, unknown>,
) => unknown;
const Mixed = mongoose.Schema.Types.Mixed;

/**
 * MongoDB adapter (Mongoose).
 *
 * Accepts a Mongoose `Connection` (from `mongoose.createConnection(uri)` or the
 * default `mongoose.connection`). Users, identities, codes, and sessions live
 * in their own collections; identities are queried directly so provider lookups
 * stay a single indexed query. Ids are UUID strings stored in `_id`.
 *
 * `init()` builds indexes; it is optional but recommended.
 */
export class MongoAdapter implements RadonAdapter {
  private readonly conn: MongoConn;
  private readonly prefix: string;
  private readonly User: MongoModel;
  private readonly Identity: MongoModel;
  private readonly Code: MongoModel;
  private readonly Session: MongoModel;

  constructor(connection: Connection, options: MongoAdapterOptions = {}) {
    this.conn = connection as unknown as MongoConn;
    this.prefix = options.collectionPrefix ?? "radon_";
    this.User = this.model("User", userSchema(), `${this.prefix}users`);
    this.Identity = this.model(
      "Identity",
      identitySchema(),
      `${this.prefix}identities`,
    );
    this.Code = this.model("Code", codeSchema(), `${this.prefix}codes`);
    this.Session = this.model(
      "Session",
      sessionSchema(),
      `${this.prefix}sessions`,
    );
  }

  /** Register (or reuse) a model on this connection, bound to a collection. */
  private model(name: string, schema: unknown, collection: string): MongoModel {
    const modelName = `Radon_${this.prefix}${name}`;
    const existing = this.conn.models[modelName];
    if (existing) return existing;
    return this.conn.model(modelName, schema, collection);
  }

  async init(): Promise<void> {
    await Promise.all([
      this.User.init(),
      this.Identity.init(),
      this.Code.init(),
      this.Session.init(),
    ]);
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const doc = (await this.User.findById(id).lean().exec()) as UserDoc | null;
    return doc ? docToUser(doc) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const doc = (await this.User.findOne({ email: email.toLowerCase() })
      .lean()
      .exec()) as UserDoc | null;
    return doc ? docToUser(doc) : null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const identity = (await this.Identity.findOne({ provider, providerAccountId })
      .lean()
      .exec()) as IdentityDoc | null;
    if (!identity) return null;
    return this.findUserById(identity.userId);
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const doc: UserDoc = {
      _id: randomUUID(),
      email: data.email ? data.email.toLowerCase() : null,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    await this.User.create({ ...doc });
    return docToUser(doc);
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.email !== undefined) {
      set.email = patch.email ? patch.email.toLowerCase() : null;
    }
    if (patch.emailVerified !== undefined) set.emailVerified = patch.emailVerified;
    if (patch.metadata !== undefined) set.metadata = patch.metadata;
    const doc = (await this.User.findByIdAndUpdate(id, { $set: set }, { new: true })
      .lean()
      .exec()) as UserDoc | null;
    if (!doc) throw new Error(`user ${id} not found`);
    return docToUser(doc);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const now = new Date();
    const doc: IdentityDoc = {
      _id: randomUUID(),
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
    await this.Identity.create({ ...doc });
    return docToIdentity(doc);
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const docs = (await this.Identity.find({ userId })
      .lean()
      .exec()) as IdentityDoc[];
    return docs.map(docToIdentity);
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const doc: CodeDoc = {
      _id: randomUUID(),
      identifier: data.identifier,
      codeHash: data.codeHash,
      purpose: data.purpose,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      metadata: data.metadata ?? {},
      createdAt: data.createdAt,
    };
    await this.Code.create({ ...doc });
    return docToCode(doc);
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    const doc = (await this.Code.findOne({
      identifier,
      purpose,
      consumedAt: null,
    })
      .sort({ createdAt: -1 })
      .lean()
      .exec()) as CodeDoc | null;
    return doc ? docToCode(doc) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const set: Record<string, unknown> = {};
    if (patch.attempts !== undefined) set.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) set.consumedAt = patch.consumedAt;
    const doc = (await this.Code.findByIdAndUpdate(id, { $set: set }, { new: true })
      .lean()
      .exec()) as CodeDoc | null;
    return doc ? docToCode(doc) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    await this.Code.updateMany(
      { identifier, purpose, consumedAt: null },
      { $set: { consumedAt: new Date() } },
    ).exec();
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    return this.Code.countDocuments({
      identifier,
      purpose,
      createdAt: { $gte: since },
    }).exec();
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const res = await this.Code.deleteMany({ expiresAt: { $lt: now } }).exec();
    return res.deletedCount ?? 0;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const now = new Date();
    const doc: SessionDoc = {
      _id: randomUUID(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
    await this.Session.create({ ...doc });
    return docToSession(doc);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    const doc = (await this.Session.findOne({ tokenHash })
      .lean()
      .exec()) as SessionDoc | null;
    return doc ? docToSession(doc) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.Session.deleteOne({ tokenHash }).exec();
  }

  async deleteUserSessions(userId: string): Promise<void> {
    await this.Session.deleteMany({ userId }).exec();
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const res = await this.Session.deleteMany({
      expiresAt: { $lt: now },
    }).exec();
    return res.deletedCount ?? 0;
  }
}

// ─── Document shapes ──────────────────────────────────────────────────────
interface UserDoc {
  _id: string;
  email: string | null;
  emailVerified: boolean;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
}
interface IdentityDoc {
  _id: string;
  userId: string;
  provider: string;
  providerAccountId: string;
  metadata: Metadata;
  createdAt: Date;
}
interface CodeDoc {
  _id: string;
  identifier: string;
  codeHash: string;
  purpose: string;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  metadata: Metadata;
  createdAt: Date;
}
interface SessionDoc {
  _id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  metadata: Metadata;
  createdAt: Date;
}

// ─── Schemas (String _id so we control ids; no auto _id) ──────────────────
function userSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      email: { type: String, default: null },
      emailVerified: { type: Boolean, default: false },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
      updatedAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  ) as { index(fields: unknown, opts?: unknown): unknown };
  s.index({ email: 1 }, { unique: true, sparse: true });
  return s;
}
function identitySchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      userId: { type: String, required: true, index: true },
      provider: { type: String, required: true },
      providerAccountId: { type: String, required: true },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  ) as { index(fields: unknown, opts?: unknown): unknown };
  s.index({ provider: 1, providerAccountId: 1 }, { unique: true });
  return s;
}
function codeSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      identifier: { type: String, required: true },
      codeHash: { type: String, required: true },
      purpose: { type: String, required: true },
      expiresAt: { type: Date, required: true },
      attempts: { type: Number, default: 0 },
      consumedAt: { type: Date, default: null },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  ) as { index(fields: unknown, opts?: unknown): unknown };
  s.index({ identifier: 1, purpose: 1, consumedAt: 1, createdAt: -1 });
  return s;
}
function sessionSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      userId: { type: String, required: true, index: true },
      tokenHash: { type: String, required: true, unique: true },
      expiresAt: { type: Date, required: true },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  );
  return s;
}

// ─── Mappers ───────────────────────────────────────────────────────────────
function asMeta(value: unknown): Metadata {
  return value && typeof value === "object" ? (value as Metadata) : {};
}
function docToUser(doc: UserDoc): RadonUser {
  return {
    id: doc._id,
    email: doc.email,
    emailVerified: doc.emailVerified,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}
function docToIdentity(doc: IdentityDoc): RadonIdentity {
  return {
    id: doc._id,
    userId: doc.userId,
    provider: doc.provider,
    providerAccountId: doc.providerAccountId,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}
function docToCode(doc: CodeDoc): RadonOneTimeCode {
  return {
    id: doc._id,
    identifier: doc.identifier,
    codeHash: doc.codeHash,
    purpose: doc.purpose,
    expiresAt: new Date(doc.expiresAt),
    attempts: doc.attempts,
    consumedAt: doc.consumedAt ? new Date(doc.consumedAt) : null,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}
function docToSession(doc: SessionDoc): RadonSession {
  return {
    id: doc._id,
    userId: doc.userId,
    tokenHash: doc.tokenHash,
    expiresAt: new Date(doc.expiresAt),
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}

/** Convenience factory. */
export function mongoAdapter(
  connection: Connection,
  options?: MongoAdapterOptions,
): MongoAdapter {
  return new MongoAdapter(connection, options);
}
