import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Backblaze B2 — https://www.backblaze.com/docs/cloud-storage-s3-compatible-api
 *
 * B2's S3-compatible API is virtual-hosted–style against the regional endpoint
 * (`https://<bucket>.s3.<region>.backblazeb2.com`). The region is your B2
 * cluster, e.g. `us-west-004`, and must be supplied (there's no universal
 * default) — via `region` / `RADON_BACKBLAZE_REGION`.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` are your B2 **application key id**
 * and **application key** (`RADON_BACKBLAZE_ACCESS_KEY_ID` /
 * `RADON_BACKBLAZE_SECRET_ACCESS_KEY`); `bucket` / `RADON_BACKBLAZE_BUCKET`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class BackblazeProvider extends S3CompatibleProvider {
  readonly name = "backblaze";
  // No universal default cluster — require the region explicitly below.
  protected readonly defaultRegion = "";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region || "us-east-1" };
    }
    if (!ctx.region) {
      throw new InvalidConfigError(
        "Backblaze B2 needs a region (your cluster, e.g. `us-west-004`): set `region` or `RADON_BACKBLAZE_REGION`.",
      );
    }
    return {
      baseUrl: `https://${ctx.bucket}.s3.${ctx.region}.backblazeb2.com`,
      region: ctx.region,
    };
  }
}
