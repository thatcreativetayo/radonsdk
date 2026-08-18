import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * IBM Cloud Object Storage — https://cloud.ibm.com/docs/cloud-object-storage
 * (S3-compatible).
 *
 * IBM COS uses **path-style** addressing against a regional endpoint that varies
 * by resiliency/region, e.g.
 * `https://s3.us-south.cloud-object-storage.appdomain.cloud`. Provide the full
 * `endpoint`; the signing region is derived from it or set explicitly.
 *
 * Credentials: HMAC service credentials — `accessKeyId`/`secretAccessKey`
 * (`RADON_IBM_ACCESS_KEY_ID` / `RADON_IBM_SECRET_ACCESS_KEY`); `bucket` /
 * `endpoint` / `region` via options or `RADON_IBM_*`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class IbmProvider extends S3CompatibleProvider {
  readonly name = "ibm";
  protected readonly defaultRegion = "us-south";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (!ctx.customEndpoint) {
      throw new InvalidConfigError(
        "IBM COS needs an endpoint: set `endpoint` (or `RADON_IBM_ENDPOINT`) to your regional COS URL.",
      );
    }
    const base = ctx.customEndpoint.replace(/\/+$/, "");
    // Derive the signing region from the host (…/s3.<region>.cloud-object-storage…) when not set.
    const derived = /s3\.([a-z0-9-]+)\./.exec(base)?.[1];
    return { baseUrl: `${base}/${ctx.bucket}`, region: ctx.region || derived || this.defaultRegion };
  }
}
