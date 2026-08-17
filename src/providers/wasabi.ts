import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Wasabi Hot Cloud Storage — https://docs.wasabi.com/ (S3-compatible).
 *
 * Virtual-hosted–style against the regional Wasabi endpoint
 * (`https://<bucket>.s3.<region>.wasabisys.com`). Region defaults to `us-east-1`.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` options or
 * `RADON_WASABI_ACCESS_KEY_ID` / `RADON_WASABI_SECRET_ACCESS_KEY`; `bucket` /
 * `region` via options or `RADON_WASABI_BUCKET` / `RADON_WASABI_REGION`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class WasabiProvider extends S3CompatibleProvider {
  readonly name = "wasabi";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
    }
    return {
      baseUrl: `https://${ctx.bucket}.s3.${ctx.region}.wasabisys.com`,
      region: ctx.region,
    };
  }
}
