import { randomUUID } from "node:crypto";
import type {
  CollectionReference,
  Firestore,
  Timestamp,
} from "@google-cloud/firestore";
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
  };

  constructor(firestore: Firestore, options: FirebaseAdapterOptions = {}) {
    this.db = firestore;
    const p = options.collectionPrefix ?? "radon_";
    this.names = {
      users: `${p}users`,
      identities: `${p}identities`,
      codes: `${p}codes`,
      sessions: `${p}sessions`,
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

/** Convenience factory. */
export function firebaseAdapter(
  firestore: Firestore,
  options?: FirebaseAdapterOptions,
): FirebaseAdapter {
  return new FirebaseAdapter(firestore, options);
}
