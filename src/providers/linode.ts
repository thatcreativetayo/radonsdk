import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Linode / Akamai Object Storage — https://techdocs.akamai.com/cloud-computing/docs/object-storage
 * (S3-compatible).
 *
 * Virtual-hosted–style against the regional cluster endpoint
 * (`https://<bucket>.<region>.linodeobjects.com`), region e.g. `us-east-1`,
 * `eu-central-1`, `ap-south-1`.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` or
 * `RADON_LINODE_ACCESS_KEY_ID` / `RADON_LINODE_SECRET_ACCESS_KEY`; `bucket` /
 * `region` via options or `RADON_LINODE_BUCKET` / `RADON_LINODE_REGION`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class LinodeProvider extends S3CompatibleProvider {
  readonly name = "linode";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
    }
    return {
      baseUrl: `https://${ctx.bucket}.${ctx.region}.linodeobjects.com`,
      region: ctx.region,
    };
  }
}
