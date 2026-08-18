import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Ceph Object Gateway (RADOS Gateway / RGW) — https://docs.ceph.com/en/latest/radosgw/s3/
 * (self-hosted, S3-compatible).
 *
 * Self-hosted, so it needs an `endpoint` (your RGW URL) and uses **path-style**
 * addressing. The signing region is whatever your RGW zonegroup is configured
 * for (`region` / `RADON_CEPH_REGION`, default `us-east-1`).
 *
 * Credentials: the RGW user's `accessKeyId`/`secretAccessKey`
 * (`RADON_CEPH_ACCESS_KEY_ID` / `RADON_CEPH_SECRET_ACCESS_KEY`); `bucket` /
 * `endpoint` via options or `RADON_CEPH_BUCKET` / `RADON_CEPH_ENDPOINT`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class CephProvider extends S3CompatibleProvider {
  readonly name = "ceph";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (!ctx.customEndpoint) {
      throw new InvalidConfigError(
        "Ceph RGW needs an endpoint: set `endpoint` (or `RADON_CEPH_ENDPOINT`) to your gateway URL.",
      );
    }
    return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
  }
}
