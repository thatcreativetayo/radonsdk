import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Scaleway Object Storage — https://www.scaleway.com/en/docs/object-storage/
 * (S3-compatible).
 *
 * Virtual-hosted–style against the regional endpoint
 * (`https://<bucket>.s3.<region>.scw.cloud`), region e.g. `fr-par`, `nl-ams`,
 * `pl-waw`.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` or
 * `RADON_SCALEWAY_ACCESS_KEY_ID` / `RADON_SCALEWAY_SECRET_ACCESS_KEY`; `bucket` /
 * `region` via options or `RADON_SCALEWAY_BUCKET` / `RADON_SCALEWAY_REGION`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class ScalewayProvider extends S3CompatibleProvider {
  readonly name = "scaleway";
  protected readonly defaultRegion = "fr-par";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
    }
    return {
      baseUrl: `https://${ctx.bucket}.s3.${ctx.region}.scw.cloud`,
      region: ctx.region,
    };
  }
}
