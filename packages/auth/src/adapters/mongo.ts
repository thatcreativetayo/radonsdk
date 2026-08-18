import { randomUUID } from "node:crypto";
import type { Connection } from "mongoose";
import mongoose from "mongoose";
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
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    opts: Record<string, unknown>,
  ): MongoQuery;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): { exec(): Promise<unknown> };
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
  private readonly RefreshToken: MongoModel;
  private readonly ApiKey: MongoModel;
  private readonly Org: MongoModel;
  private readonly Membership: MongoModel;
  private readonly Invite: MongoModel;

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
    this.RefreshToken = this.model(
      "RefreshToken",
      refreshTokenSchema(),
      `${this.prefix}refresh_tokens`,
    );
    this.ApiKey = this.model("ApiKey", apiKeySchema(), `${this.prefix}api_keys`);
    this.Org = this.model("Org", orgSchema(), `${this.prefix}orgs`);
    this.Membership = this.model(
      "Membership",
      membershipSchema(),
      `${this.prefix}org_members`,
    );
    this.Invite = this.model(
      "Invite",
      inviteSchema(),
      `${this.prefix}org_invites`,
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
      this.RefreshToken.init(),
      this.ApiKey.init(),
      this.Org.init(),
      this.Membership.init(),
      this.Invite.init(),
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

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const docs = (await this.Session.find({ userId })
      .lean()
      .exec()) as SessionDoc[];
    return docs.map(docToSession);
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.Session.deleteOne({ _id: sessionId }).exec();
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const doc: RefreshTokenDoc = {
      _id: randomUUID(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      usedAt: null,
      revokedAt: null,
      device: data.device ?? {},
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    await this.RefreshToken.create({ ...doc });
    return docToRefreshToken(doc);
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const doc = (await this.RefreshToken.findOne({ tokenHash })
      .lean()
      .exec()) as RefreshTokenDoc | null;
    return doc ? docToRefreshToken(doc) : null;
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    await this.RefreshToken.updateOne(
      { _id: id },
      { $set: { usedAt } },
    ).exec();
  }

  async revokeRefreshToken(id: string): Promise<void> {
    await this.RefreshToken.updateOne(
      { _id: id },
      { $set: { revokedAt: new Date() } },
    ).exec();
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.RefreshToken.updateMany(
      { familyId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    ).exec();
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.RefreshToken.updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    ).exec();
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const res = await this.RefreshToken.deleteMany({
      expiresAt: { $lt: now },
    }).exec();
    return res.deletedCount ?? 0;
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const doc: ApiKeyDoc = {
      _id: randomUUID(),
      userId: data.userId,
      orgId: data.orgId,
      prefix: data.prefix,
      keyHash: data.keyHash,
      name: data.name,
      scopes: data.scopes,
      expiresAt: data.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    await this.ApiKey.create({ ...doc });
    return docToApiKey(doc);
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const doc = (await this.ApiKey.findOne({ keyHash })
      .lean()
      .exec()) as ApiKeyDoc | null;
    return doc ? docToApiKey(doc) : null;
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    const or: Record<string, unknown>[] = [];
    if (owner.userId != null) or.push({ userId: owner.userId });
    if (owner.orgId != null) or.push({ orgId: owner.orgId });
    if (or.length === 0) return [];
    const docs = (await this.ApiKey.find({ $or: or })
      .lean()
      .exec()) as ApiKeyDoc[];
    return docs.map(docToApiKey);
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    await this.ApiKey.updateOne(
      { _id: id },
      { $set: { lastUsedAt } },
    ).exec();
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.ApiKey.updateOne(
      { _id: id },
      { $set: { revokedAt: new Date() } },
    ).exec();
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const now = new Date();
    const doc: OrgDoc = {
      _id: randomUUID(),
      name: data.name,
      slug: data.slug,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    await this.Org.create({ ...doc });
    return docToOrg(doc);
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const doc = (await this.Org.findById(id).lean().exec()) as OrgDoc | null;
    return doc ? docToOrg(doc) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const doc = (await this.Org.findOne({ slug })
      .lean()
      .exec()) as OrgDoc | null;
    return doc ? docToOrg(doc) : null;
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.metadata !== undefined) set.metadata = patch.metadata;
    const doc = (await this.Org.findByIdAndUpdate(id, { $set: set }, { new: true })
      .lean()
      .exec()) as OrgDoc | null;
    if (!doc) throw new Error(`org ${id} not found`);
    return docToOrg(doc);
  }

  async deleteOrg(id: string): Promise<void> {
    await this.Org.deleteOne({ _id: id }).exec();
    await this.Membership.deleteMany({ orgId: id }).exec();
    await this.Invite.deleteMany({ orgId: id }).exec();
  }

  // ─── Memberships ───────────────────────────────────────────────────────
  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const doc: MembershipDoc = {
      _id: randomUUID(),
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    await this.Membership.create({ ...doc });
    return docToMembership(doc);
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const doc = (await this.Membership.findOne({ orgId, userId })
      .lean()
      .exec()) as MembershipDoc | null;
    return doc ? docToMembership(doc) : null;
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const docs = (await this.Membership.find({ orgId })
      .lean()
      .exec()) as MembershipDoc[];
    return docs.map(docToMembership);
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const docs = (await this.Membership.find({ userId })
      .lean()
      .exec()) as MembershipDoc[];
    return docs.map(docToMembership);
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    const doc = (await this.Membership.findOneAndUpdate(
      { orgId, userId },
      { $set: { role } },
      { new: true },
    )
      .lean()
      .exec()) as MembershipDoc | null;
    if (!doc) throw new Error("membership not found");
    return docToMembership(doc);
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    await this.Membership.deleteMany({ orgId, userId }).exec();
  }

  // ─── Invites ───────────────────────────────────────────────────────────
  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const doc: InviteDoc = {
      _id: randomUUID(),
      orgId: data.orgId,
      email: data.email,
      role: data.role,
      tokenHash: data.tokenHash,
      invitedByUserId: data.invitedByUserId,
      expiresAt: data.expiresAt,
      acceptedAt: null,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    await this.Invite.create({ ...doc });
    return docToInvite(doc);
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const doc = (await this.Invite.findOne({ tokenHash })
      .lean()
      .exec()) as InviteDoc | null;
    return doc ? docToInvite(doc) : null;
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    await this.Invite.updateOne(
      { _id: id },
      { $set: { acceptedAt } },
    ).exec();
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const docs = (await this.Invite.find({ orgId })
      .lean()
      .exec()) as InviteDoc[];
    return docs.map(docToInvite);
  }

  async deleteInvite(id: string): Promise<void> {
    await this.Invite.deleteOne({ _id: id }).exec();
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const [identities, sessions, refreshTokenDocs, apiKeyDocs, memberships] =
      await Promise.all([
        this.listIdentities(userId),
        this.listUserSessions(userId),
        this.RefreshToken.find({ userId }).lean().exec() as Promise<
          RefreshTokenDoc[]
        >,
        this.ApiKey.find({ userId }).lean().exec() as Promise<ApiKeyDoc[]>,
        this.listUserOrgs(userId),
      ]);
    return {
      user,
      identities,
      sessions,
      refreshTokens: refreshTokenDocs.map(docToRefreshToken),
      apiKeys: apiKeyDocs.map(docToApiKey),
      memberships,
    };
  }

  async deleteUser(userId: string): Promise<void> {
    // Delete children first (cascade), then the user row.
    const user = await this.findUserById(userId);
    await Promise.all([
      this.Identity.deleteMany({ userId }).exec(),
      this.Session.deleteMany({ userId }).exec(),
      this.RefreshToken.deleteMany({ userId }).exec(),
      this.ApiKey.deleteMany({ userId }).exec(),
      this.Membership.deleteMany({ userId }).exec(),
    ]);
    // One-time codes are keyed by identifier (email/phone), not userId; drop any
    // that match the user's email.
    if (user?.email) {
      await this.Code.deleteMany({ identifier: user.email }).exec();
    }
    await this.User.deleteOne({ _id: userId }).exec();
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
interface RefreshTokenDoc {
  _id: string;
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  device: DeviceInfo;
  metadata: Metadata;
  createdAt: Date;
}
interface ApiKeyDoc {
  _id: string;
  userId: string | null;
  orgId: string | null;
  prefix: string;
  keyHash: string;
  name: string;
  scopes: string[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  metadata: Metadata;
  createdAt: Date;
}
interface OrgDoc {
  _id: string;
  name: string;
  slug: string;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
}
interface MembershipDoc {
  _id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  metadata: Metadata;
  createdAt: Date;
}
interface InviteDoc {
  _id: string;
  orgId: string;
  email: string;
  role: OrgRole;
  tokenHash: string;
  invitedByUserId: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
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
function refreshTokenSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      userId: { type: String, required: true, index: true },
      tokenHash: { type: String, required: true, unique: true },
      familyId: { type: String, required: true, index: true },
      expiresAt: { type: Date, required: true },
      usedAt: { type: Date, default: null },
      revokedAt: { type: Date, default: null },
      device: { type: Mixed, default: {} },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  );
  return s;
}
function apiKeySchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      userId: { type: String, default: null, index: true },
      orgId: { type: String, default: null, index: true },
      prefix: { type: String, required: true },
      keyHash: { type: String, required: true, unique: true },
      name: { type: String, required: true },
      scopes: { type: [String], default: [] },
      expiresAt: { type: Date, default: null },
      lastUsedAt: { type: Date, default: null },
      revokedAt: { type: Date, default: null },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  );
  return s;
}
function orgSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      name: { type: String, required: true },
      slug: { type: String, required: true, unique: true },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
      updatedAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  );
  return s;
}
function membershipSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      orgId: { type: String, required: true },
      userId: { type: String, required: true, index: true },
      role: { type: String, required: true },
      metadata: { type: Mixed, default: {} },
      createdAt: { type: Date, required: true },
    },
    { _id: false, versionKey: false },
  ) as { index(fields: unknown, opts?: unknown): unknown };
  s.index({ orgId: 1, userId: 1 }, { unique: true });
  return s;
}
function inviteSchema(): unknown {
  const s = new LooseSchema(
    {
      _id: { type: String },
      orgId: { type: String, required: true, index: true },
      email: { type: String, required: true },
      role: { type: String, required: true },
      tokenHash: { type: String, required: true, unique: true },
      invitedByUserId: { type: String, default: null },
      expiresAt: { type: Date, required: true },
      acceptedAt: { type: Date, default: null },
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
function docToRefreshToken(doc: RefreshTokenDoc): RadonRefreshToken {
  return {
    id: doc._id,
    userId: doc.userId,
    tokenHash: doc.tokenHash,
    familyId: doc.familyId,
    expiresAt: new Date(doc.expiresAt),
    usedAt: doc.usedAt ? new Date(doc.usedAt) : null,
    revokedAt: doc.revokedAt ? new Date(doc.revokedAt) : null,
    device:
      doc.device && typeof doc.device === "object"
        ? (doc.device as DeviceInfo)
        : {},
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}
function docToApiKey(doc: ApiKeyDoc): RadonApiKey {
  return {
    id: doc._id,
    userId: doc.userId,
    orgId: doc.orgId,
    prefix: doc.prefix,
    keyHash: doc.keyHash,
    name: doc.name,
    scopes: Array.isArray(doc.scopes) ? doc.scopes : [],
    expiresAt: doc.expiresAt ? new Date(doc.expiresAt) : null,
    lastUsedAt: doc.lastUsedAt ? new Date(doc.lastUsedAt) : null,
    revokedAt: doc.revokedAt ? new Date(doc.revokedAt) : null,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}
function docToOrg(doc: OrgDoc): RadonOrg {
  return {
    id: doc._id,
    name: doc.name,
    slug: doc.slug,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}
function docToMembership(doc: MembershipDoc): RadonOrgMembership {
  return {
    id: doc._id,
    orgId: doc.orgId,
    userId: doc.userId,
    role: doc.role,
    metadata: asMeta(doc.metadata),
    createdAt: new Date(doc.createdAt),
  };
}
function docToInvite(doc: InviteDoc): RadonOrgInvite {
  return {
    id: doc._id,
    orgId: doc.orgId,
    email: doc.email,
    role: doc.role,
    tokenHash: doc.tokenHash,
    invitedByUserId: doc.invitedByUserId,
    expiresAt: new Date(doc.expiresAt),
    acceptedAt: doc.acceptedAt ? new Date(doc.acceptedAt) : null,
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
