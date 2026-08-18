import { randomUUID } from "node:crypto";
import type { RadonEngine } from "../engine/radon.js";
import { sha256Hex, timingSafeEqualStr } from "../engine/encryption.js";
import { generateToken } from "../engine/crypto.js";
import { RefreshTokenInvalidError } from "../errors.js";
import { SessionManager } from "../session/manager.js";
import type { DeviceInfo } from "../types/entities.js";
import { requireAdapterMethod } from "./capability.js";
import type { EventBus } from "./events.js";

/**
 * Refresh-token provider (Pro).
 *
 * Implements the short-lived access token + long-lived refresh token pattern
 * with **rotation on use** and **reuse detection**:
 *
 *   - `issue()` returns a short access JWT and an opaque refresh token. Only a
 *     hash of the refresh token is stored (encryption-at-rest is unnecessary
 *     for a value we only ever verify, not read back — hashing is strictly
 *     stronger here).
 *   - `refresh()` verifies the presented refresh token, marks it used, and
 *     issues a brand-new pair in the same *family*. Presenting an
 *     already-used refresh token (a sign of theft/replay) revokes the whole
 *     family and throws.
 *   - `revoke()` / `revokeAllForUser()` invalidate refresh tokens.
 */

export interface RefreshTokenProviderOptions {
  engine: RadonEngine;
  /** Session manager used to mint the short-lived access token. */
  sessions: SessionManager;
  /** Access-token lifetime in seconds. Default 900 (15 min). */
  accessTtlSec?: number;
  /** Refresh-token lifetime in ms. Default 30 days. */
  refreshTtlMs?: number;
  /** Bytes of entropy in a refresh token. Default 32. */
  refreshTokenBytes?: number;
  events?: EventBus;
}

export interface IssuePairInput {
  userId: string;
  /** Extra claims embedded in the access JWT. */
  claims?: Record<string, unknown>;
  /** Device/context metadata for multi-device tracking. */
  device?: DeviceInfo;
}

export interface TokenPair {
  accessToken: string;
  accessExpiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
  /** The rotation family this pair belongs to. */
  familyId: string;
}

const DEFAULT_ACCESS_TTL_SEC = 15 * 60;
const DEFAULT_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class RefreshTokenProvider {
  private readonly accessTtlSec: number;
  private readonly refreshTtlMs: number;
  private readonly refreshTokenBytes: number;

  constructor(private readonly opts: RefreshTokenProviderOptions) {
    this.accessTtlSec = opts.accessTtlSec ?? DEFAULT_ACCESS_TTL_SEC;
    this.refreshTtlMs = opts.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS;
    this.refreshTokenBytes = opts.refreshTokenBytes ?? 32;
  }

  /** Issue a fresh access + refresh pair for a user (new family). */
  async issue(input: IssuePairInput): Promise<TokenPair> {
    if (!input?.userId || typeof input.userId !== "string") {
      throw new RefreshTokenInvalidError("A userId is required to issue tokens.");
    }
    const familyId = randomUUID();
    return this.mint(input.userId, familyId, input.claims, input.device);
  }

  /**
   * Exchange a refresh token for a new pair, rotating the old token. Reuse of an
   * already-consumed token revokes the family and throws.
   */
  async refresh(
    refreshToken: string,
    options: { claims?: Record<string, unknown>; device?: DeviceInfo } = {},
  ): Promise<TokenPair> {
    if (!refreshToken || typeof refreshToken !== "string") {
      throw new RefreshTokenInvalidError();
    }
    const adapter = this.opts.engine.adapter;
    const find = requireAdapterMethod(adapter, "findRefreshTokenByHash", "refresh tokens");
    const now = this.opts.engine.config.now();

    const hash = sha256Hex(refreshToken);
    const record = await find(hash);
    if (!record) throw new RefreshTokenInvalidError();

    // Constant-time confirmation of the hash we looked up.
    if (!timingSafeEqualStr(record.tokenHash, hash)) {
      throw new RefreshTokenInvalidError();
    }
    if (record.revokedAt) throw new RefreshTokenInvalidError();
    if (record.expiresAt.getTime() <= now.getTime()) {
      throw new RefreshTokenInvalidError("The refresh token has expired.");
    }

    // Reuse detection: a token presented after it was already rotated means the
    // token was replayed (likely stolen). Burn the whole family.
    if (record.usedAt) {
      const revokeFamily = requireAdapterMethod(
        adapter,
        "revokeRefreshTokenFamily",
        "refresh tokens",
      );
      await revokeFamily(record.familyId);
      await this.opts.events?.emit("refresh.reuse_detected", {
        userId: record.userId,
        familyId: record.familyId,
      });
      throw new RefreshTokenInvalidError("Refresh token reuse detected; session revoked.");
    }

    // Mark the presented token used, then mint the next pair in the family.
    const markUsed = requireAdapterMethod(adapter, "markRefreshTokenUsed", "refresh tokens");
    await markUsed(record.id, now);

    const pair = await this.mint(
      record.userId,
      record.familyId,
      options.claims,
      options.device ?? record.device,
    );
    await this.opts.events?.emit("refresh.rotated", {
      userId: record.userId,
      familyId: record.familyId,
    });
    return pair;
  }

  /** Revoke a single refresh token (by its plaintext value). */
  async revoke(refreshToken: string): Promise<void> {
    const adapter = this.opts.engine.adapter;
    const find = requireAdapterMethod(adapter, "findRefreshTokenByHash", "refresh tokens");
    const revoke = requireAdapterMethod(adapter, "revokeRefreshToken", "refresh tokens");
    const record = await find(sha256Hex(refreshToken));
    if (record) await revoke(record.id);
  }

  /** Revoke every refresh token for a user ("log out everywhere"). */
  async revokeAllForUser(userId: string): Promise<void> {
    const revokeAll = requireAdapterMethod(
      this.opts.engine.adapter,
      "revokeUserRefreshTokens",
      "refresh tokens",
    );
    await revokeAll(userId);
  }

  // ─── internals ─────────────────────────────────────────────────────────
  private async mint(
    userId: string,
    familyId: string,
    claims: Record<string, unknown> | undefined,
    device: DeviceInfo | undefined,
  ): Promise<TokenPair> {
    const adapter = this.opts.engine.adapter;
    const create = requireAdapterMethod(adapter, "createRefreshToken", "refresh tokens");
    const now = this.opts.engine.config.now();

    const access = this.opts.sessions.issue(userId, {
      claims: { ...claims, typ: "access", fam: familyId },
      expiresInSec: this.accessTtlSec,
    });

    const refreshToken = generateToken(this.refreshTokenBytes);
    const refreshExpiresAt = new Date(now.getTime() + this.refreshTtlMs);
    await create({
      userId,
      tokenHash: sha256Hex(refreshToken),
      familyId,
      expiresAt: refreshExpiresAt,
      device: device ?? {},
    });

    return {
      accessToken: access.token,
      accessExpiresAt: access.expiresAt,
      refreshToken,
      refreshExpiresAt,
      familyId,
    };
  }
}
