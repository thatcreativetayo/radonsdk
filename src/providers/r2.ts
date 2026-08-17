import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Cloudflare R2 — https://developers.cloudflare.com/r2/api/s3/
 *
 * R2 is S3-compatible, so it inherits the whole SigV4 REST implementation. It
 * uses **path-style** addressing against your account endpoint
 * (`https://<accountId>.r2.cloudflarestorage.com/<bucket>/<key>`) and the fixed
 * signing region `auto`.
 *
 * Credentials: `accessKeyId` + `secretAccessKey` options or
 * `RADON_R2_ACCESS_KEY_ID` / `RADON_R2_SECRET_ACCESS_KEY`. Account: `accountId`
 * option or `RADON_R2_ACCOUNT_ID` (or supply a full `endpoint`). Bucket:
 * `bucket` / `RADON_R2_BUCKET`.
 *
 * R2 buckets are private by default and have no automatic public URL — set
 * `publicUrl` to your r2.dev subdomain or custom domain to use public
 * `getUrl(key)`; otherwise use `getUrl(key, { signed: true })`.
 *
 * Free tier — no Radon Pro license required.
 */
export class R2Provider extends S3CompatibleProvider {
  readonly name = "r2";
  // R2 always signs with region "auto".
  protected readonly defaultRegion = "auto";

  protected endpointFor(ctx: {
    region: string;
    bucket: string;
    customEndpoint?: string;
  }): S3EndpointResolution {
    const origin = ctx.customEndpoint
      ? ctx.customEndpoint.replace(/\/+$/, "")
      : `https://${this.accountId()}.r2.cloudflarestorage.com`;
    return { baseUrl: `${origin}/${ctx.bucket}`, region: "auto" };
  }

  private accountId(): string {
    const id = this.optionalCredential("accountId");
    if (!id) {
      throw new InvalidConfigError(
        "R2 needs an account id: set `accountId` (or `RADON_R2_ACCOUNT_ID`), or pass a full `endpoint`.",
      );
    }
    return id;
  }
}
