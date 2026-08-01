import { createHash } from "node:crypto";
import { LicenseInvalidError } from "../errors.js";
import { getFetch } from "../senders/types.js";

/**
 * Radon Pro license client.
 *
 * Verifies a license key against the license service (see `license-service/`)
 * and caches a successful result for the **process lifetime** — the verify
 * endpoint is pinged at most once, never per auth request.
 *
 * The check runs inside the SDK's async `init()`. Pro-provider access before a
 * successful check throws {@link LicenseRequiredError}.
 */

export interface LicenseClientOptions {
  /** The license key from the consumer's config. */
  licenseKey: string;
  /** Verify endpoint. Defaults to the hosted service or RADON_LICENSE_URL. */
  verifyUrl?: string;
  /**
   * Stable identifier for this deployment, used for the anti-sharing domain
   * lock. Defaults to a hash of `appUrl`/hostname. Pass explicitly in
   * multi-host deployments so all hosts share one instance id.
   */
  instanceId?: string;
  /** The app's public URL/domain, used to derive `instanceId` if not given. */
  appUrl?: string;
  /** Injectable fetch (tests, proxies). */
  fetch?: typeof fetch;
  /** Network timeout in ms. Default 8000. */
  timeoutMs?: number;
}

export interface LicenseStatus {
  valid: boolean;
  plan?: string;
  reason?: string;
  /** True when validated offline via a signed key rather than the endpoint. */
  offline?: boolean;
}

const DEFAULT_VERIFY_URL =
  process.env.RADON_LICENSE_URL ?? "https://licenses.radon.dev/verify";

export class LicenseClient {
  private readonly licenseKey: string;
  private readonly verifyUrl: string;
  private readonly instanceId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  /** Cached result for the process lifetime (null until first check). */
  private cached: LicenseStatus | null = null;

  constructor(options: LicenseClientOptions) {
    this.licenseKey = options.licenseKey.trim();
    this.verifyUrl = options.verifyUrl ?? DEFAULT_VERIFY_URL;
    this.instanceId = options.instanceId ?? deriveInstanceId(options.appUrl);
    this.fetchImpl = getFetch(options.fetch);
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  /** True once a valid license has been confirmed this process. */
  get isValid(): boolean {
    return this.cached?.valid === true;
  }

  get status(): LicenseStatus | null {
    return this.cached;
  }

  /**
   * Verify the license. Caches success for the process lifetime; subsequent
   * calls return the cached result without touching the network.
   *
   * Order of attempts:
   *   1. If the key is a signed offline key, validate its signature locally.
   *   2. Otherwise call the verify endpoint (domain-locked).
   * A confirmed-invalid key throws {@link LicenseInvalidError}; a network
   * failure on an unsigned key also throws (fail closed).
   */
  async verify(): Promise<LicenseStatus> {
    if (this.cached?.valid) return this.cached;

    if (!this.licenseKey) {
      throw new LicenseInvalidError("no license key provided");
    }

    // 1. Offline signed key (defense in depth / works if the service is down).
    const offline = verifyOfflineKey(this.licenseKey);
    if (offline) {
      this.cached = { valid: true, plan: offline.plan, offline: true };
      return this.cached;
    }

    // 2. Endpoint check.
    let result: LicenseStatus;
    try {
      result = await this.callEndpoint();
    } catch (err) {
      throw new LicenseInvalidError(
        `could not reach the license service (${String(err)})`,
      );
    }

    if (!result.valid) {
      throw new LicenseInvalidError(result.reason ?? "invalid");
    }
    this.cached = result;
    return result;
  }

  private async callEndpoint(): Promise<LicenseStatus> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.verifyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: this.licenseKey,
          instanceId: this.instanceId,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { valid: false, reason: `http_${res.status}` };
      }
      return (await res.json()) as LicenseStatus;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Derive a stable instance id (domain lock) from the app's URL/hostname.
 * We hash it so the raw domain isn't sent in the clear and ids are uniform.
 */
export function deriveInstanceId(appUrl?: string): string {
  const source =
    appUrl ??
    process.env.RADON_APP_URL ??
    process.env.RADON_INSTANCE_ID ??
    process.env.VERCEL_URL ??
    process.env.RENDER_EXTERNAL_URL ??
    hostname();
  let host = source;
  try {
    host = new URL(source.includes("://") ? source : `https://${source}`).hostname;
  } catch {
    /* use source as-is */
  }
  return createHash("sha256").update(host.toLowerCase()).digest("hex").slice(0, 32);
}

function hostname(): string {
  try {
    // Avoid a hard import of node:os at module load for edge runtimes.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return process.env.HOSTNAME ?? "localhost";
  } catch {
    return "localhost";
  }
}

/**
 * Offline signed-key format (optional): `RDN1.<base64url(payload)>.<sig>`, where
 * the signature is HMAC-SHA256 over the payload using a public verification
 * secret shipped with Radon. Plain `RDN-XXXX-...` keys are NOT offline keys and
 * return null here so the endpoint check runs. This exists so licenses keep
 * working during a brief license-service outage.
 */
function verifyOfflineKey(_key: string): { plan: string } | null {
  // Reserved for signed keys (prefix "RDN1."). Standard keys use the endpoint.
  if (!_key.startsWith("RDN1.")) return null;
  // Signed-key verification would go here (HMAC over payload). For now, standard
  // keys are the norm; this hook keeps the door open without weakening the gate.
  return null;
}
