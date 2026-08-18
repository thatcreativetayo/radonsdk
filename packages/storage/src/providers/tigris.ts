import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Tigris — https://www.tigrisdata.com/docs/ (globally-distributed, S3-compatible).
 *
 * Path-style against the Tigris S3 endpoint (`https://t3.storage.dev` /
 * `https://fly.storage.tigris.dev`), signing region `auto`. Tigris is a global
 * S3-compatible store built on FoundationDB with automatic edge caching.
 *
 * Credentials: `accessKeyId`/`secretAccessKey`
 * (`RADON_TIGRIS_ACCESS_KEY_ID` / `RADON_TIGRIS_SECRET_ACCESS_KEY`); `bucket` /
 * `RADON_TIGRIS_BUCKET`. Override the host with `endpoint` if needed.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class TigrisProvider extends S3CompatibleProvider {
  readonly name = "tigris";
  protected readonly defaultRegion = "auto";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    const origin = ctx.customEndpoint
      ? ctx.customEndpoint.replace(/\/+$/, "")
      : "https://t3.storage.dev";
    return { baseUrl: `${origin}/${ctx.bucket}`, region: "auto" };
  }
}
