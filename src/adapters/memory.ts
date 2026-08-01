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
  RadonIdentity,
  RadonOneTimeCode,
  RadonSession,
  RadonUser,
} from "../types/entities.js";

/**
 * In-memory adapter.
 *
 * The reference implementation of `RadonAdapter`. It has no external
 * dependencies, so it doubles as (a) documentation of exactly what an adapter
 * must do and (b) the backing store for the engine's unit tests. Not for
 * production — all state lives in process memory and is lost on restart.
 */
export class MemoryAdapter implements RadonAdapter {
  private users = new Map<string, RadonUser>();
  private identities = new Map<string, RadonIdentity>();
  private codes = new Map<string, RadonOneTimeCode>();
  private sessions = new Map<string, RadonSession>();

  /** Wipe all state. Handy between tests. */
  reset(): void {
    this.users.clear();
    this.identities.clear();
    this.codes.clear();
    this.sessions.clear();
  }

  // ─── Users ────────────────────────────────────────────────────────────
  async findUserById(id: string): Promise<RadonUser | null> {
    const user = this.users.get(id);
    return user ? clone(user) : null;
  }

  async findUserByEmail(email: string): Promise<RadonUser | null> {
    const needle = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email && user.email.toLowerCase() === needle) return clone(user);
    }
    return null;
  }

  async findUserByProvider(
    provider: string,
    providerAccountId: string,
  ): Promise<RadonUser | null> {
    for (const identity of this.identities.values()) {
      if (
        identity.provider === provider &&
        identity.providerAccountId === providerAccountId
      ) {
        const user = this.users.get(identity.userId);
        return user ? clone(user) : null;
      }
    }
    return null;
  }

  async createUser(data: CreateUserData): Promise<RadonUser> {
    const now = new Date();
    const user: RadonUser = {
      id: randomUUID(),
      email: data.email,
      emailVerified: data.emailVerified,
      metadata: data.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, user);
    return clone(user);
  }

  async updateUser(id: string, patch: UpdateUserData): Promise<RadonUser> {
    const user = this.users.get(id);
    if (!user) throw new Error(`user ${id} not found`);
    if (patch.email !== undefined) user.email = patch.email;
    if (patch.emailVerified !== undefined) user.emailVerified = patch.emailVerified;
    if (patch.metadata !== undefined) user.metadata = patch.metadata;
    user.updatedAt = new Date();
    return clone(user);
  }

  // ─── Identities ───────────────────────────────────────────────────────
  async linkIdentity(data: LinkIdentityData): Promise<RadonIdentity> {
    const identity: RadonIdentity = {
      id: randomUUID(),
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.identities.set(identity.id, identity);
    return clone(identity);
  }

  async listIdentities(userId: string): Promise<RadonIdentity[]> {
    const out: RadonIdentity[] = [];
    for (const identity of this.identities.values()) {
      if (identity.userId === userId) out.push(clone(identity));
    }
    return out;
  }

  // ─── One-time codes ───────────────────────────────────────────────────
  async createOneTimeCode(
    data: CreateOneTimeCodeData,
  ): Promise<RadonOneTimeCode> {
    const code: RadonOneTimeCode = {
      id: randomUUID(),
      identifier: data.identifier,
      codeHash: data.codeHash,
      purpose: data.purpose,
      expiresAt: data.expiresAt,
      attempts: 0,
      consumedAt: null,
      metadata: data.metadata ?? {},
      createdAt: data.createdAt,
    };
    this.codes.set(code.id, code);
    return clone(code);
  }

  async findActiveOneTimeCode(
    identifier: string,
    purpose: string,
  ): Promise<RadonOneTimeCode | null> {
    let latest: RadonOneTimeCode | null = null;
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.consumedAt === null
      ) {
        if (!latest || code.createdAt.getTime() > latest.createdAt.getTime()) {
          latest = code;
        }
      }
    }
    return latest ? clone(latest) : null;
  }

  async updateOneTimeCode(
    id: string,
    patch: UpdateOneTimeCodeData,
  ): Promise<RadonOneTimeCode | null> {
    const code = this.codes.get(id);
    if (!code) return null;
    if (patch.attempts !== undefined) code.attempts = patch.attempts;
    if (patch.consumedAt !== undefined) code.consumedAt = patch.consumedAt;
    return clone(code);
  }

  async invalidateOneTimeCodes(
    identifier: string,
    purpose: string,
  ): Promise<void> {
    const now = new Date();
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.consumedAt === null
      ) {
        code.consumedAt = now;
      }
    }
  }

  async countOneTimeCodes(
    identifier: string,
    purpose: string,
    since: Date,
  ): Promise<number> {
    let count = 0;
    for (const code of this.codes.values()) {
      if (
        code.identifier === identifier &&
        code.purpose === purpose &&
        code.createdAt.getTime() >= since.getTime()
      ) {
        count++;
      }
    }
    return count;
  }

  async deleteExpiredOneTimeCodes(now: Date): Promise<number> {
    let deleted = 0;
    for (const [id, code] of this.codes) {
      if (code.expiresAt.getTime() < now.getTime()) {
        this.codes.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────
  async createSession(data: CreateSessionData): Promise<RadonSession> {
    const session: RadonSession = {
      id: randomUUID(),
      userId: data.userId,
      tokenHash: data.tokenHash,
      expiresAt: data.expiresAt,
      metadata: data.metadata ?? {},
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return clone(session);
  }

  async findSessionByTokenHash(tokenHash: string): Promise<RadonSession | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) return clone(session);
    }
    return null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.tokenHash === tokenHash) {
        this.sessions.delete(id);
        return;
      }
    }
  }

  async deleteUserSessions(userId: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.userId === userId) this.sessions.delete(id);
    }
  }

  async deleteExpiredSessions(now: Date): Promise<number> {
    let deleted = 0;
    for (const [id, session] of this.sessions) {
      if (session.expiresAt.getTime() < now.getTime()) {
        this.sessions.delete(id);
        deleted++;
      }
    }
    return deleted;
  }
}

/** Deep clone so callers can't mutate internal state by reference. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Convenience factory. */
export function memoryAdapter(): MemoryAdapter {
  return new MemoryAdapter();
}
