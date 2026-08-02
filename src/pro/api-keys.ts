import { randomBytes } from "node:crypto";
import type { RadonEngine } from "../engine/radon.js";
import { sha256Hex, timingSafeEqualStr } from "../engine/encryption.js";
import { ApiKeyInvalidError, RadonError } from "../errors.js";
import type { Metadata, RadonApiKey } from "../types/entities.js";
import { requireAdapterMethod } from "./capability.js";
import type { EventBus } from "./events.js";

/**
 * API key auth (Pro) — for service-to-service / CLI use, separate from user
 * login. Keys are tied to a user and/or an org.
 *
 * A key looks like `rk_<prefix>_<secret>`:
 *   - `rk_` — a fixed, greppable brand prefix (configurable).
 *   - `<prefix>` — a short public identifier, safe to show in dashboards.
 *   - `<secret>` — high-entropy; only its hash is stored. Shown to the caller
 *     exactly once at creation.
 *
 * Verification is timing-safe and checks expiry + revocation.
 */

export interface ApiKeyProviderOptions {
  engine: RadonEngine;
  /** Brand prefix, e.g. "rk". Default "rk". */
  keyPrefix?: string;
  /** Bytes of entropy in the secret portion. Default 24. */
  secretBytes?: number;
  events?: EventBus;
}

export interface CreateApiKeyInput {
  /** Owning user (at least one of userId/orgId required). */
  userId?: string;
  /** Owning org. */
  orgId?: string;
  name: string;
  scopes?: string[];
  /** Absolute expiry, or null for non-expiring. Default null. */
  expiresAt?: Date | null;
  metadata?: Metadata;
}

export interface CreateApiKeyResult {
  /** The full plaintext key — show ONCE, never retrievable again. */
  key: string;
  record: PublicApiKey;
}

/** An API key record with the hash omitted (safe to return to callers). */
export type PublicApiKey = Omit<RadonApiKey, "keyHash">;

export class ApiKeyProvider {
  private readonly brand: string;
  private readonly secretBytes: number;

  constructor(private readonly opts: ApiKeyProviderOptions) {
    this.brand = opts.keyPrefix ?? "rk";
    this.secretBytes = opts.secretBytes ?? 24;
  }

  /** Create a new API key. Returns the plaintext once. */
  async create(input: CreateApiKeyInput): Promise<CreateApiKeyResult> {
    if (!input || (!input.userId && !input.orgId)) {
      throw new RadonError("invalid_config", "An API key requires a userId or an orgId.");
    }
    if (!input.name || typeof input.name !== "string") {
      throw new RadonError("invalid_config", "An API key requires a name.");
    }
    const create = requireAdapterMethod(this.opts.engine.adapter, "createApiKey", "API keys");

    // Public prefix (8 hex) + secret.
    const publicPrefix = randomBytes(4).toString("hex");
    const secret = randomBytes(this.secretBytes).toString("base64url");
    const fullKey = `${this.brand}_${publicPrefix}_${secret}`;

    const record = await create({
      userId: input.userId ?? null,
      orgId: input.orgId ?? null,
      prefix: `${this.brand}_${publicPrefix}`,
      keyHash: sha256Hex(fullKey),
      name: input.name,
      scopes: input.scopes ?? [],
      expiresAt: input.expiresAt ?? null,
      metadata: input.metadata ?? {},
    });

    await this.opts.events?.emit("apikey.created", { apiKey: record });
    return { key: fullKey, record: stripHash(record) };
  }

  /**
   * Verify a presented API key. Returns the matching record (hash stripped) or
   * throws {@link ApiKeyInvalidError}. Updates `lastUsedAt` on success.
   */
  async verify(presentedKey: string): Promise<PublicApiKey> {
    if (!presentedKey || typeof presentedKey !== "string") {
      throw new ApiKeyInvalidError();
    }
    const adapter = this.opts.engine.adapter;
    const find = requireAdapterMethod(adapter, "findApiKeyByHash", "API keys");
    const hash = sha256Hex(presentedKey);
    const record = await find(hash);
    if (!record) throw new ApiKeyInvalidError();

    // Constant-time re-check of the hash.
    if (!timingSafeEqualStr(record.keyHash, hash)) throw new ApiKeyInvalidError();
    if (record.revokedAt) throw new ApiKeyInvalidError();
    const now = this.opts.engine.config.now();
    if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) {
      throw new ApiKeyInvalidError("The API key has expired.");
    }

    // Best-effort last-used tracking.
    const touch = adapter.touchApiKey?.bind(adapter);
    if (touch) await touch(record.id, now);

    return stripHash(record);
  }

  /** List a user's or org's API keys (hashes stripped). */
  async list(owner: { userId?: string; orgId?: string }): Promise<PublicApiKey[]> {
    const list = requireAdapterMethod(this.opts.engine.adapter, "listApiKeys", "API keys");
    const keys = await list(owner);
    return keys.map(stripHash);
  }

  /** Revoke an API key by its id. */
  async revoke(apiKeyId: string): Promise<void> {
    const revoke = requireAdapterMethod(this.opts.engine.adapter, "revokeApiKey", "API keys");
    await revoke(apiKeyId);
    await this.opts.events?.emit("apikey.revoked", { apiKeyId });
  }
}

function stripHash(record: RadonApiKey): PublicApiKey {
  const { keyHash: _omit, ...rest } = record;
  void _omit;
  return rest;
}
