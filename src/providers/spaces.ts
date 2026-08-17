import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * DigitalOcean Spaces — https://docs.digitalocean.com/products/spaces/ (S3-compatible).
 *
 * Virtual-hosted–style against the regional Spaces endpoint
 * (`https://<bucket>.<region>.digitaloceanspaces.com`), region e.g. `nyc3`,
 * `ams3`, `sgp1`. Public objects are also served from the Spaces CDN — set
 * `publicUrl` to your `<bucket>.<region>.cdn.digitaloceanspaces.com` domain.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` (the Spaces access keys) or
 * `RADON_SPACES_ACCESS_KEY_ID` / `RADON_SPACES_SECRET_ACCESS_KEY`; `bucket` /
 * `region` via options or `RADON_SPACES_BUCKET` / `RADON_SPACES_REGION`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class SpacesProvider extends S3CompatibleProvider {
  readonly name = "spaces";
  protected readonly defaultRegion = "nyc3";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
    }
    return {
      baseUrl: `https://${ctx.bucket}.${ctx.region}.digitaloceanspaces.com`,
      region: ctx.region,
      publicUrl: `https://${ctx.bucket}.${ctx.region}.digitaloceanspaces.com`,
    };
  }
}
