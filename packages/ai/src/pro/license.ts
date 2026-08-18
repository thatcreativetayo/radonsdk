import { LicenseInvalidError } from "../errors.js";
import { getFetch } from "../core/http.js";

/**
 * Radon Pro license client.
 *
 * Verifies a license key against the license service and caches a successful
 * result for the **process lifetime** — the verify endpoint is pinged at most
 * once, never per request. Ported from `@radonsdk/payments` / `@radonsdk/auth`'s
 * `pro/license.ts` so every Radon SDK shares one license and one enforcement
 * model.
 *
 * The check runs inside `await ai.init()`. Using a Pro provider — or a Pro
 * feature (embeddings, vision, structured output, fallback chains) — before a
 * successful check throws {@link LicenseRequiredError} (see the gate in
 * `RadonAI`). On success the SDK prints a watermark:
 * `[radon] licensed to: a***@example.com`.
 */

export interface LicenseClientOptions {
  /** The license key from the consumer's config (e.g. "radon_…"). */
  licenseKey: string;
  /** Verify endpoint. Defaults to the hosted service or RADON_LICENSE_URL. */
  verifyUrl?: string;
  /** Injectable fetch (tests, proxies). */
  fetch?: typeof fetch;
  /** Network timeout in ms. Default 8000. */
  timeoutMs?: number;
  /** Print the "licensed to" watermark on a successful check. Default true. */
  watermark?: boolean;
  /** Injectable logger for the watermark (defaults to console.log). */
  log?: (message: string) => void;
}

/** The `/verify` response shape returned by the license service. */
export interface LicenseStatus {
  valid: boolean;
  /** The buyer's email, returned on a valid key (used for the watermark). */
  email?: string;
}

const DEFAULT_VERIFY_URL =
  process.env.RADON_LICENSE_URL ?? "https://radon-license-api.onrender.com/verify";

export class LicenseClient {
  private readonly licenseKey: string;
  private readonly verifyUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly watermark: boolean;
  private readonly log: (message: string) => void;

  /** Cached result for the process lifetime (null until first check). */
  private cached: LicenseStatus | null = null;

  constructor(options: LicenseClientOptions) {
    this.licenseKey = options.licenseKey.trim();
    this.verifyUrl = options.verifyUrl ?? DEFAULT_VERIFY_URL;
    this.fetchImpl = getFetch(options.fetch);
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.watermark = options.watermark ?? true;
    this.log = options.log ?? ((m) => console.log(m));
  }

  /** True once a valid license has been confirmed this process. */
  get isValid(): boolean {
    return this.cached?.valid === true;
  }

  get status(): LicenseStatus | null {
    return this.cached;
  }

  /**
   * Verify the license against the service. Caches success for the process
   * lifetime; subsequent calls return the cached result without touching the
   * network. A confirmed-invalid key OR a network failure throws
   * {@link LicenseInvalidError} (fail closed). Prints the watermark on success.
   */
  async verify(): Promise<LicenseStatus> {
    if (this.cached?.valid) return this.cached;

    if (!this.licenseKey) {
      throw new LicenseInvalidError("no license key provided");
    }

    let result: LicenseStatus;
    try {
      result = await this.callEndpoint();
    } catch (err) {
      throw new LicenseInvalidError(`could not reach the license service (${String(err)})`);
    }

    if (!result.valid) {
      throw new LicenseInvalidError("the license key is invalid or revoked");
    }

    this.cached = result;
    if (this.watermark) {
      this.log(`[radon] licensed to: ${maskEmail(result.email)}`);
    }
    return result;
  }

  private async callEndpoint(): Promise<LicenseStatus> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.verifyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: this.licenseKey }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { valid: false };
      }
      return (await res.json()) as LicenseStatus;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Mask an email for the console watermark: keep the first character of the
 * local part and the full domain, star out the rest. `alice@example.com` →
 * `a***@example.com`. Falls back to a generic label if no email is present.
 */
export function maskEmail(email: string | undefined): string {
  if (!email || typeof email !== "string" || !email.includes("@")) {
    return "***";
  }
  const [local, domain] = email.split("@");
  const head = local && local.length > 0 ? local[0] : "*";
  return `${head}***@${domain}`;
}
