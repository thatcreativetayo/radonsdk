import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Google Cloud Storage — via the S3-interoperable XML API.
 * https://cloud.google.com/storage/docs/interoperability
 *
 * GCS offers an S3-compatible XML API that accepts AWS Signature V4 when you use
 * **HMAC interoperability keys** (a service account's access key id + secret,
 * created under Cloud Storage → Settings → Interoperability). This lets Radon
 * drive GCS with the same zero-dependency SigV4 path as the rest of the family —
 * no `@google-cloud/storage` dependency. Addressing is **path-style** against
 * `https://storage.googleapis.com/<bucket>`, signing region `auto`.
 *
 * Credentials: the HMAC key's `accessKeyId`/`secretAccessKey`
 * (`RADON_GCS_ACCESS_KEY_ID` / `RADON_GCS_SECRET_ACCESS_KEY`); `bucket` /
 * `RADON_GCS_BUCKET`. Public objects are served from
 * `https://storage.googleapis.com/<bucket>/<key>`.
 *
 * (For the JSON API with service-account/OAuth auth instead of HMAC keys, drop to
 * `native()` and call it via the returned HttpClient.)
 *
 * Pro tier — requires a Radon Pro license.
 */
export class GcsProvider extends S3CompatibleProvider {
  readonly name = "gcs";
  protected readonly defaultRegion = "auto";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    const origin = ctx.customEndpoint
      ? ctx.customEndpoint.replace(/\/+$/, "")
      : "https://storage.googleapis.com";
    return {
      baseUrl: `${origin}/${ctx.bucket}`,
      // GCS's SigV4 interop accepts "auto"; a specific bucket location also works.
      region: ctx.region || "auto",
      publicUrl: `${origin}/${ctx.bucket}`,
    };
  }
}
