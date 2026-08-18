import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * SeaweedFS — https://github.com/seaweedfs/seaweedfs/wiki/Amazon-S3-API
 * (self-hosted, S3-compatible via its S3 API gateway).
 *
 * SeaweedFS exposes an S3 gateway (default port 8333). Point `endpoint` at it;
 * addressing is **path-style** and the signing region is configurable
 * (`region` / `RADON_SEAWEEDFS_REGION`, default `us-east-1`). Enable auth on the
 * gateway (`-s3.config`) to use access/secret keys.
 *
 * Credentials: `accessKeyId`/`secretAccessKey`
 * (`RADON_SEAWEEDFS_ACCESS_KEY_ID` / `RADON_SEAWEEDFS_SECRET_ACCESS_KEY`);
 * `bucket` / `endpoint` via options or `RADON_SEAWEEDFS_BUCKET` /
 * `RADON_SEAWEEDFS_ENDPOINT`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class SeaweedFsProvider extends S3CompatibleProvider {
  readonly name = "seaweedfs";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (!ctx.customEndpoint) {
      throw new InvalidConfigError(
        "SeaweedFS needs an endpoint: set `endpoint` (or `RADON_SEAWEEDFS_ENDPOINT`) to your S3 gateway URL.",
      );
    }
    return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
  }
}
