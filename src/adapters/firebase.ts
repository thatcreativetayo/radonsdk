import { randomUUID } from "node:crypto";
import type {
  CollectionReference,
  Firestore,
  Timestamp,
} from "@google-cloud/firestore";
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

export interface FirebaseAdapterOptions {
  /** Collection-name prefix. Default "radon_". */
  collectionPrefix?: string;
}

/**
 * Firebase / Firestore adapter.
 *
 * Accepts a `Firestore` instance (from `firebase-admin/firestore` or the
 * `@google-cloud/firestore` SDK). Each entity is a document keyed by its Radon
 * id in a top-level collection. Timestamps are stored as JS `Date` (Firestore
 * converts these to `Timestamp` on write); metadata is stored as a nested map.
 *
 * Firestore has no schema and creates collections lazily, so there is no
 * `init()`. Single-field indexes are automatic; the queries here need no
 * composite indexes (each filters on equality plus at most one ordered field
 * that Firestore auto-indexes).
 */
export class FirebaseAdapter implements RadonAdapter {
  private readonly db: Firestore;
  private readonly names: {
    users: string;
    identities: string;
    codes: string;
    sessions: string;
    refreshTokens: string;
    apiKeys: string;
    orgs: string;
    orgMembers: string;
    orgInvites: string;
  };

  constructor(firestore: Firestore, options: FirebaseAdapterOptions = {}) {
    this.db = firestore;
    const p = options.collectionPrefix ?? "radon_";
    this.names = {
      users: `${p}users`,
      identities: `${p}identities`,
      codes: `${p}codes`,
      sessions: `${p}sessions`,
      refreshTokens: `${p}refresh_tokens`,
      apiKeys: `${p}api_keys`,
      orgs: `${p}orgs`,
      orgMembers: `${p}org_members`,
      orgInvites: `${p}org_invites`,
    };
  }

  private get users(): CollectionReference {
    return this.db.collection(this.names.users);
  }
  private get identities(): CollectionReference {
    return this.db.collection(this.names.identities);
  }
  private get codes(): CollectionReference {
    return this.db.collection(this.names.codes);
  }
  private get sessions(): CollectionReference {
    return this.db.collection(this.names.sessions);
  }
  private get refreshTokens(): CollectionReference {
    return this.db.collection(this.names.refreshTokens);
  }
  private get apiKeys(): CollectionReference {
    return this.db.collection(this.names.apiKeys);
  }
  private get orgs(): CollectionReference {
    return this.db.collection(this.names.orgs);
  }
  private get orgMembers(): CollectionReference {
    return this.db.collection(this.names.orgMembers);
  }
  private get orgInvites(): CollectionReference {
    return this.db.collection(this.names.orgInvites);
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const snap = await this.users.doc(id).get();
    return snap.exists ? docToUser(snap.id, snap.data()!) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const snap = await this.users
      .where("emailLower", "==", email.toLowerCase())
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToUser(doc.id, doc.data());
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    const snap = await this.identities
      .where("provider", "==", provider)
      .where("providerAccountId", "==", providerAccountId)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    const userId = doc.data().userId as string;
    return this.findUserById(userId);
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const id = randomUUID();
    const now = new Date();
    const email = data.email ? data.email.toLowerCase() : null;
    await this.users.doc(id).set({
      email: data.email,
      emailLower: email,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    });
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
    const ref = this.users.doc(id);
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.email !== undefined) {
      update.email = patch.email;
      update.emailLower = patch.email ? patch.email.toLowerCase() : null;
    }
    if (patch.emailVerified !== undefined) update.emailVerified = patch.emailVerified;
    if (patch.metadata !== undefined) update.metadata = patch.metadata;
    await ref.update(update);
    const snap = await ref.get();
    if (!snap.exists) throw new Error(`user ${id} not found`);
    return docToUser(snap.id, snap.data()!);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const id = randomUUID();
    const now = new Date();
    await this.identities.doc(id).set({
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: now,
    });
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
    const snap = await this.identities.where("userId", "==", userId).get();
    return snap.docs.map((d) => docToIdentity(d.id, d.data()));
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const id = randomUUID();
    await this.codes.doc(id).set({
      identifier: data.identifier,
      codeHash: data.codeHash,
      purpose: data.purpose,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      metadata: data.metadata ?? {},
      createdAt: data.createdAt,
    });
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
    const snap = await this.codes
      .where("identifier", "==", identifier)
      .where("purpose", "==", purpose)
      .where("consumedAt", "==", null)
      .orderBy("createdAt", "desc")
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToCode(doc.id, doc.data());
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const ref = this.codes.doc(id);
    const update: Record<string, unknown> = {};
    if (patch.attempts !== undefined) update.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) update.consumedAt = patch.consumedAt;
    if (Object.keys(update).length > 0) await ref.update(update);
    const snap = await ref.get();
    return snap.exists ? docToCode(snap.id, snap.data()!) : null;
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    const snap = await this.codes
      .where("identifier", "==", identifier)
      .where("purpose", "==", purpose)
      .where("consumedAt", "==", null)
      .get();
    if (snap.empty) return;
    const now = new Date();
    const batch = this.db.batch();
    for (const doc of snap.docs) batch.update(doc.ref, { consumedAt: now });
    await batch.commit();
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    const snap = await this.codes
      .where("identifier", "==", identifier)
      .where("purpose", "==", purpose)
      .where("createdAt", ">=", since)
      .count()
      .get();
    return snap.data().count;
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    const snap = await this.codes.where("expiresAt", "<", now).get();
    return this.deleteAll(snap.docs.map((d) => d.ref));
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const id = randomUUID();
    const now = new Date();
    await this.sessions.doc(id).set({
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: now,
    });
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
    const snap = await this.sessions
      .where("tokenHash", "==", tokenHash)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToSession(doc.id, doc.data());
  }

  async deleteSession(tokenHash: string): Promise<void> {
    const snap = await this.sessions
      .where("tokenHash", "==", tokenHash)
      .limit(1)
      .get();
    const [doc] = snap.docs;
    if (doc) await doc.ref.delete();
  }

  async deleteUserSessions(userId: string): Promise<void> {
    const snap = await this.sessions.where("userId", "==", userId).get();
    await this.deleteAll(snap.docs.map((d) => d.ref));
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    const snap = await this.sessions.where("expiresAt", "<", now).get();
    return this.deleteAll(snap.docs.map((d) => d.ref));
  }

  // ─── Multi-device sessions ────────────────────────────────────────────
  async listUserSessions(userId: string): Promise<RadonSession[]> {
    const snap = await this.sessions.where("userId", "==", userId).get();
    return snap.docs.map((d) => docToSession(d.id, d.data()));
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.sessions.doc(sessionId).delete();
  }

  // ─── Refresh tokens ────────────────────────────────────────────────────
  async createRefreshToken(
    data: CreateRefreshTokenData,
  ): Promise<RadonRefreshToken> {
    const id = randomUUID();
    const now = new Date();
    await this.refreshTokens.doc(id).set({
      userId: data.userId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      usedAt: null,
      revokedAt: null,
      device: data.device ?? {},
      metadata: data.metadata ?? {},
      createdAt: now,
    });
    return {
      id,
      userId: data.userId,
      tokenHash: data.tokenHash,
      familyId: data.familyId,
      expiresAt: data.expiresAt,
      usedAt: null,
      revokedAt: null,
      device: data.device ?? {},
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<RadonRefreshToken | null> {
    const snap = await this.refreshTokens
      .where("tokenHash", "==", tokenHash)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToRefreshToken(doc.id, doc.data());
  }

  async markRefreshTokenUsed(id: string, usedAt: Date): Promise<void> {
    await this.refreshTokens.doc(id).update({ usedAt });
  }

  async revokeRefreshToken(id: string): Promise<void> {
    await this.refreshTokens.doc(id).update({ revokedAt: new Date() });
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    const snap = await this.refreshTokens
      .where("familyId", "==", familyId)
      .where("revokedAt", "==", null)
      .get();
    if (snap.empty) return;
    const now = new Date();
    const batch = this.db.batch();
    for (const doc of snap.docs) batch.update(doc.ref, { revokedAt: now });
    await batch.commit();
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    const snap = await this.refreshTokens
      .where("userId", "==", userId)
      .where("revokedAt", "==", null)
      .get();
    if (snap.empty) return;
    const now = new Date();
    const batch = this.db.batch();
    for (const doc of snap.docs) batch.update(doc.ref, { revokedAt: now });
    await batch.commit();
  }

  async deleteExpiredRefreshTokens(now: Date): Promise<number> {
    const snap = await this.refreshTokens.where("expiresAt", "<", now).get();
    return this.deleteAll(snap.docs.map((d) => d.ref));
  }

  // ─── API keys ──────────────────────────────────────────────────────────
  async createApiKey(data: CreateApiKeyData): Promise<RadonApiKey> {
    const id = randomUUID();
    const now = new Date();
    await this.apiKeys.doc(id).set({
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
      createdAt: now,
    });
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
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async findApiKeyByHash(keyHash: string): Promise<RadonApiKey | null> {
    const snap = await this.apiKeys
      .where("keyHash", "==", keyHash)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToApiKey(doc.id, doc.data());
  }

  async listApiKeys(owner: {
    userId?: string;
    orgId?: string;
  }): Promise<RadonApiKey[]> {
    if (owner.userId != null) {
      const snap = await this.apiKeys
        .where("userId", "==", owner.userId)
        .get();
      return snap.docs.map((d) => docToApiKey(d.id, d.data()));
    }
    if (owner.orgId != null) {
      const snap = await this.apiKeys.where("orgId", "==", owner.orgId).get();
      return snap.docs.map((d) => docToApiKey(d.id, d.data()));
    }
    return [];
  }

  async touchApiKey(id: string, lastUsedAt: Date): Promise<void> {
    await this.apiKeys.doc(id).update({ lastUsedAt });
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.apiKeys.doc(id).update({ revokedAt: new Date() });
  }

  // ─── Orgs ──────────────────────────────────────────────────────────────
  async createOrg(data: CreateOrgData): Promise<RadonOrg> {
    const id = randomUUID();
    const now = new Date();
    await this.orgs.doc(id).set({
      name: data.name,
      slug: data.slug,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    });
    return {
      id,
      name: data.name,
      slug: data.slug,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
  }

  async findOrgById(id: string): Promise<RadonOrg | null> {
    const snap = await this.orgs.doc(id).get();
    return snap.exists ? docToOrg(snap.id, snap.data()!) : null;
  }

  async findOrgBySlug(slug: string): Promise<RadonOrg | null> {
    const snap = await this.orgs.where("slug", "==", slug).limit(1).get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToOrg(doc.id, doc.data());
  }

  async updateOrg(
    id: string,
    patch: { name?: string; metadata?: Metadata },
  ): Promise<RadonOrg> {
    const ref = this.orgs.doc(id);
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.metadata !== undefined) update.metadata = patch.metadata;
    await ref.update(update);
    const snap = await ref.get();
    if (!snap.exists) throw new Error(`org ${id} not found`);
    return docToOrg(snap.id, snap.data()!);
  }

  async deleteOrg(id: string): Promise<void> {
    await this.orgs.doc(id).delete();
    const members = await this.orgMembers.where("orgId", "==", id).get();
    await this.deleteAll(members.docs.map((d) => d.ref));
    const invites = await this.orgInvites.where("orgId", "==", id).get();
    await this.deleteAll(invites.docs.map((d) => d.ref));
  }

  async addMember(data: CreateMembershipData): Promise<RadonOrgMembership> {
    const existing = await this.findMembership(data.orgId, data.userId);
    if (existing) return existing;
    const id = randomUUID();
    const now = new Date();
    await this.orgMembers.doc(id).set({
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata: data.metadata ?? {},
      createdAt: now,
    });
    return {
      id,
      orgId: data.orgId,
      userId: data.userId,
      role: data.role,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async findMembership(
    orgId: string,
    userId: string,
  ): Promise<RadonOrgMembership | null> {
    const snap = await this.orgMembers
      .where("orgId", "==", orgId)
      .where("userId", "==", userId)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToMembership(doc.id, doc.data());
  }

  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const snap = await this.orgMembers.where("orgId", "==", orgId).get();
    return snap.docs.map((d) => docToMembership(d.id, d.data()));
  }

  async listUserOrgs(userId: string): Promise<RadonOrgMembership[]> {
    const snap = await this.orgMembers.where("userId", "==", userId).get();
    return snap.docs.map((d) => docToMembership(d.id, d.data()));
  }

  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrgRole,
  ): Promise<RadonOrgMembership> {
    const snap = await this.orgMembers
      .where("orgId", "==", orgId)
      .where("userId", "==", userId)
      .limit(1)
      .get();
    const [doc] = snap.docs;
    if (!doc) throw new Error("membership not found");
    await doc.ref.update({ role });
    const updated = await doc.ref.get();
    return docToMembership(updated.id, updated.data()!);
  }

  async removeMember(orgId: string, userId: string): Promise<void> {
    const snap = await this.orgMembers
      .where("orgId", "==", orgId)
      .where("userId", "==", userId)
      .get();
    await this.deleteAll(snap.docs.map((d) => d.ref));
  }

  async createInvite(data: CreateInviteData): Promise<RadonOrgInvite> {
    const id = randomUUID();
    const now = new Date();
    await this.orgInvites.doc(id).set({
      orgId: data.orgId,
      email: data.email,
      role: data.role,
      tokenHash: data.tokenHash,
      invitedByUserId: data.invitedByUserId,
      expiresAt: data.expiresAt,
      acceptedAt: null,
      metadata: data.metadata ?? {},
      createdAt: now,
    });
    return {
      id,
      orgId: data.orgId,
      email: data.email,
      role: data.role,
      tokenHash: data.tokenHash,
      invitedByUserId: data.invitedByUserId,
      expiresAt: data.expiresAt,
      acceptedAt: null,
      metadata: data.metadata ?? {},
      createdAt: now,
    };
  }

  async findInviteByHash(tokenHash: string): Promise<RadonOrgInvite | null> {
    const snap = await this.orgInvites
      .where("tokenHash", "==", tokenHash)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const [doc] = snap.docs;
    if (!doc) return null;
    return docToInvite(doc.id, doc.data());
  }

  async markInviteAccepted(id: string, acceptedAt: Date): Promise<void> {
    await this.orgInvites.doc(id).update({ acceptedAt });
  }

  async listOrgInvites(orgId: string): Promise<RadonOrgInvite[]> {
    const snap = await this.orgInvites.where("orgId", "==", orgId).get();
    return snap.docs.map((d) => docToInvite(d.id, d.data()));
  }

  async deleteInvite(id: string): Promise<void> {
    await this.orgInvites.doc(id).delete();
  }

  // ─── GDPR export + cascade deletion ────────────────────────────────────
  async exportUserData(userId: string): Promise<UserDataExport> {
    const user = await this.findUserById(userId);
    const [identities, sessions, refreshSnap, apiKeySnap, memberships] =
      await Promise.all([
        this.listIdentities(userId),
        this.listUserSessions(userId),
        this.refreshTokens.where("userId", "==", userId).get(),
        this.apiKeys.where("userId", "==", userId).get(),
        this.listUserOrgs(userId),
      ]);
    return {
      user,
      identities,
      sessions,
      refreshTokens: refreshSnap.docs.map((d) =>
        docToRefreshToken(d.id, d.data()),
      ),
      apiKeys: apiKeySnap.docs.map((d) => docToApiKey(d.id, d.data())),
      memberships,
    };
  }

  async deleteUser(userId: string): Promise<void> {
    // Delete children first (cascade), then the user doc.
    const user = await this.findUserById(userId);
    const [identities, sessions, refreshTokens, apiKeys, members] =
      await Promise.all([
        this.identities.where("userId", "==", userId).get(),
        this.sessions.where("userId", "==", userId).get(),
        this.refreshTokens.where("userId", "==", userId).get(),
        this.apiKeys.where("userId", "==", userId).get(),
        this.orgMembers.where("userId", "==", userId).get(),
      ]);
    const refs = [
      ...identities.docs,
      ...sessions.docs,
      ...refreshTokens.docs,
      ...apiKeys.docs,
      ...members.docs,
    ].map((d) => d.ref);
    // One-time codes are keyed by identifier (email/phone), not userId; drop
    // any that match the user's email.
    if (user?.email) {
      const codes = await this.codes
        .where("identifier", "==", user.email)
        .get();
      for (const doc of codes.docs) refs.push(doc.ref);
    }
    await this.deleteAll(refs);
    await this.users.doc(userId).delete();
  }

  /** Delete refs in batches of 400 (under Firestore's 500-write batch limit). */
  private async deleteAll(
    refs: { delete(): unknown }[],
  ): Promise<number> {
    let deleted = 0;
    for (let i = 0; i < refs.length; i += 400) {
      const chunk = refs.slice(i, i + 400);
      const batch = this.db.batch();
      // biome-ignore lint: FirebaseFirestore.DocumentReference typing varies by SDK build.
      for (const ref of chunk) batch.delete(ref as never);
      await batch.commit();
      deleted += chunk.length;
    }
    return deleted;
  }
}

// ─── Doc → entity mappers ─────────────────────────────────────────────────
type Doc = FirebaseFirestore.DocumentData;

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  // Firestore Timestamp has a toDate() method.
  if (value && typeof (value as Timestamp).toDate === "function") {
    return (value as Timestamp).toDate();
  }
  return new Date(value as string | number);
}
function asMeta(value: unknown): Metadata {
  return value && typeof value === "object" ? (value as Metadata) : {};
}
function docToUser(id: string, d: Doc): RadonUser {
  return {
    id,
    email: (d.email ?? null) as string | null,
    emailVerified: Boolean(d.emailVerified),
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
  };
}
function docToIdentity(id: string, d: Doc): RadonIdentity {
  return {
    id,
    userId: d.userId as string,
    provider: d.provider as string,
    providerAccountId: d.providerAccountId as string,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToCode(id: string, d: Doc): RadonOneTimeCode {
  return {
    id,
    identifier: d.identifier as string,
    codeHash: d.codeHash as string,
    purpose: d.purpose as string,
    expiresAt: toDate(d.expiresAt),
    attempts: (d.attempts ?? 0) as number,
    consumedAt: d.consumedAt ? toDate(d.consumedAt) : null,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToSession(id: string, d: Doc): RadonSession {
  return {
    id,
    userId: d.userId as string,
    tokenHash: d.tokenHash as string,
    expiresAt: toDate(d.expiresAt),
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToRefreshToken(id: string, d: Doc): RadonRefreshToken {
  return {
    id,
    userId: d.userId as string,
    tokenHash: d.tokenHash as string,
    familyId: d.familyId as string,
    expiresAt: toDate(d.expiresAt),
    usedAt: d.usedAt ? toDate(d.usedAt) : null,
    revokedAt: d.revokedAt ? toDate(d.revokedAt) : null,
    device: (d.device && typeof d.device === "object"
      ? (d.device as DeviceInfo)
      : {}) as DeviceInfo,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToApiKey(id: string, d: Doc): RadonApiKey {
  return {
    id,
    userId: (d.userId ?? null) as string | null,
    orgId: (d.orgId ?? null) as string | null,
    prefix: d.prefix as string,
    keyHash: d.keyHash as string,
    name: d.name as string,
    scopes: Array.isArray(d.scopes) ? (d.scopes as string[]) : [],
    expiresAt: d.expiresAt ? toDate(d.expiresAt) : null,
    lastUsedAt: d.lastUsedAt ? toDate(d.lastUsedAt) : null,
    revokedAt: d.revokedAt ? toDate(d.revokedAt) : null,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToOrg(id: string, d: Doc): RadonOrg {
  return {
    id,
    name: d.name as string,
    slug: d.slug as string,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
  };
}
function docToMembership(id: string, d: Doc): RadonOrgMembership {
  return {
    id,
    orgId: d.orgId as string,
    userId: d.userId as string,
    role: d.role as OrgRole,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}
function docToInvite(id: string, d: Doc): RadonOrgInvite {
  return {
    id,
    orgId: d.orgId as string,
    email: d.email as string,
    role: d.role as OrgRole,
    tokenHash: d.tokenHash as string,
    invitedByUserId: (d.invitedByUserId ?? null) as string | null,
    expiresAt: toDate(d.expiresAt),
    acceptedAt: d.acceptedAt ? toDate(d.acceptedAt) : null,
    metadata: asMeta(d.metadata),
    createdAt: toDate(d.createdAt),
  };
}

/** Convenience factory. */
export function firebaseAdapter(
  firestore: Firestore,
  options?: FirebaseAdapterOptions,
): FirebaseAdapter {
  return new FirebaseAdapter(firestore, options);
}
