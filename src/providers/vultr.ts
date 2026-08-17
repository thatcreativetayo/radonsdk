import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Vultr Object Storage — https://www.vultr.com/docs/vultr-object-storage/
 * (S3-compatible).
 *
 * Virtual-hosted–style against the regional endpoint
 * (`https://<bucket>.<region>.vultrobjects.com`), region e.g. `ewr1`, `sjc1`.
 * Vultr signs with region `us-east-1` regardless of the host region.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` or
 * `RADON_VULTR_ACCESS_KEY_ID` / `RADON_VULTR_SECRET_ACCESS_KEY`; `bucket` /
 * host `region` via options or `RADON_VULTR_BUCKET` / `RADON_VULTR_REGION`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class VultrProvider extends S3CompatibleProvider {
  readonly name = "vultr";
  protected readonly defaultRegion = "ewr1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: "us-east-1" };
    }
    return {
      baseUrl: `https://${ctx.bucket}.${ctx.region}.vultrobjects.com`,
      // Vultr's SigV4 signing region is fixed to us-east-1.
      region: "us-east-1",
    };
  }
}
