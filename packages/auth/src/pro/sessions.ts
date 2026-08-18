import { randomUUID } from "node:crypto";
import type { RadonEngine } from "../engine/radon.js";
import { timingSafeEqualStr } from "../engine/encryption.js";
import { UserNotFoundError } from "../errors.js";
import { SessionManager } from "../session/manager.js";
import type { DeviceInfo, RadonSession, RadonUser } from "../types/entities.js";
import { requireAdapterMethod } from "./capability.js";
import type { EventBus } from "./events.js";

/**
 * Session management (Pro): multi-device tracking, anonymous/guest sessions,
 * account upgrade, and admin impersonation.
 *
 * These build on the engine's DB-backed sessions (so they can be listed and
 * individually revoked) rather than the stateless JWTs — a stateless token
 * can't be enumerated or revoked server-side.
 */

const GUEST_PROVIDER = "guest";

export interface SessionProviderOptions {
  engine: RadonEngine;
  /** JWT manager for minting bearer tokens alongside DB sessions. */
  sessions: SessionManager;
  events?: EventBus;
}

/** A session with device metadata surfaced for "active devices" UIs. */
export interface DeviceSession {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  device: DeviceInfo;
  /** True if this is the session the current request is using. */
  current?: boolean;
}

export interface CreateSessionInput {
  userId: string;
  device?: DeviceInfo;
  ttlMs?: number;
}

export interface GuestResult {
  user: RadonUser;
  /** DB-backed session token (opaque). */
  token: string;
  session: RadonSession;
}

export class SessionProvider {
  constructor(private readonly opts: SessionProviderOptions) {}

  /** Create a DB-backed session carrying device metadata. Returns the opaque token. */
  async create(input: CreateSessionInput): Promise<{ token: string; session: RadonSession }> {
    if (!input?.userId) throw new UserNotFoundError();
    const { token, session } = await this.opts.engine.createSession({
      userId: input.userId,
      ttlMs: input.ttlMs,
      metadata: { device: input.device ?? {} },
    });
    const user = await this.opts.engine.adapter.findUserById(input.userId);
    if (user) {
      await this.opts.events?.emit("session.created", { session, user });
    }
    return { token, session };
  }

  /**
   * List a user's active sessions with device/timestamp metadata. Pass the
   * current request's token to flag which session is "this device".
   */
  async listDevices(userId: string, currentToken?: string): Promise<DeviceSession[]> {
    const list = requireAdapterMethod(
      this.opts.engine.adapter,
      "listUserSessions",
      "multi-device sessions",
    );
    const sessions = await list(userId);
    const currentHash = currentToken
      ? this.opts.engine.config.hasher.hash(currentToken)
      : null;
    const now = this.opts.engine.config.now().getTime();
    return sessions
      .filter((s) => s.expiresAt.getTime() > now)
      .map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        device: (s.metadata.device as DeviceInfo | undefined) ?? {},
        current: currentHash ? timingSafeEqualStr(s.tokenHash, currentHash) : undefined,
      }));
  }

  /** Revoke a single session (one device) by its id. */
  async revokeDevice(sessionId: string): Promise<void> {
    const del = requireAdapterMethod(
      this.opts.engine.adapter,
      "deleteSessionById",
      "multi-device sessions",
    );
    await del(sessionId);
    await this.opts.events?.emit("session.revoked", { userId: "", sessionId });
  }

  /** Revoke a single session by its opaque token. */
  async revoke(token: string): Promise<void> {
    await this.opts.engine.revokeSession(token);
    await this.opts.events?.emit("session.revoked", { userId: "" });
  }

  /** Revoke all of a user's sessions ("log out everywhere"). */
  async revokeAll(userId: string): Promise<void> {
    await this.opts.engine.revokeUserSessions(userId);
    await this.opts.events?.emit("session.revoked", { userId, all: true });
  }

  // ─── Anonymous / guest sessions ─────────────────────────────────────────

  /**
   * Create an anonymous guest: a real user row with no auth method yet, plus a
   * session. Associate data with `user.id`; later call {@link upgrade} to attach
   * a real auth method without losing that data.
   */
  async createGuest(options: { device?: DeviceInfo; metadata?: Record<string, unknown> } = {}): Promise<GuestResult> {
    const { user } = await this.opts.engine.resolveUser({
      provider: GUEST_PROVIDER,
      providerAccountId: `guest_${randomUUID()}`,
      userMetadata: { ...options.metadata, guest: true },
    });
    const { token, session } = await this.opts.engine.createSession({
      userId: user.id,
      metadata: { device: options.device ?? {}, guest: true },
    });
    await this.opts.events?.emit("session.created", { session, user });
    return { user, token, session };
  }

  /** Whether a user is still an unclaimed guest. */
  async isGuest(userId: string): Promise<boolean> {
    const user = await this.opts.engine.adapter.findUserById(userId);
    return user?.metadata.guest === true;
  }

  /**
   * Upgrade a guest into a full account by attaching a verified auth identity,
   * keeping the same user id (and thus all associated data). Typically called
   * from a provider's verify step: pass the verified email/provider details.
   */
  async upgrade(input: {
    userId: string;
    provider: string;
    providerAccountId: string;
    email?: string | null;
    emailVerified?: boolean;
  }): Promise<{ user: RadonUser }> {
    const adapter = this.opts.engine.adapter;
    const user = await adapter.findUserById(input.userId);
    if (!user) throw new UserNotFoundError();

    // Attach the new identity to the existing (guest) user.
    await adapter.linkIdentity({
      userId: user.id,
      provider: input.provider,
      providerAccountId: input.providerAccountId,
    });

    // Clear the guest flag and set email if provided.
    const nextMeta = { ...user.metadata };
    delete nextMeta.guest;
    const updated = await adapter.updateUser(user.id, {
      metadata: nextMeta,
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.emailVerified !== undefined ? { emailVerified: input.emailVerified } : {}),
    });
    await this.opts.events?.emit("user.updated", { user: updated });
    return { user: updated };
  }

  // ─── Impersonation ──────────────────────────────────────────────────────

  /**
   * Generate a session token for another user, for support/debugging.
   *
   * ⚠️ SECURITY — READ THIS ⚠️
   * This is deliberately powerful: it mints a fully valid session for ANY user
   * with no credential check. Radon has NO notion of who an admin is and will
   * NOT check authorization for you. The CALLING APP MUST have already verified
   * that the current actor is a privileged admin authorized to impersonate,
   * BEFORE calling this. Misuse is a full account-takeover primitive.
   *
   * Safeguards baked in:
   *   - The issued token carries `act` (actor) and `imp: true` claims so your
   *     app and audit logs can tell impersonated sessions apart from real ones.
   *   - An `impersonation` event is emitted for audit trails.
   *   - Impersonation sessions default to a short TTL (1 hour).
   *
   * @param adminUserId  The verified admin performing the impersonation (for audit).
   * @param targetUserId The user to impersonate.
   */
  async impersonate(
    adminUserId: string,
    targetUserId: string,
    options: { expiresInSec?: number; reason?: string } = {},
  ): Promise<{ token: string; expiresAt: Date }> {
    if (!adminUserId || !targetUserId) {
      throw new UserNotFoundError();
    }
    // Confirm the target exists so we don't mint tokens for ghosts.
    const target = await this.opts.engine.adapter.findUserById(targetUserId);
    if (!target) throw new UserNotFoundError();

    const result = this.opts.sessions.issue(targetUserId, {
      claims: {
        imp: true,
        act: adminUserId,
        ...(options.reason ? { reason: options.reason } : {}),
      },
      expiresInSec: options.expiresInSec ?? 60 * 60,
    });
    await this.opts.events?.emit("impersonation", { adminUserId, targetUserId });
    return result;
  }
}
