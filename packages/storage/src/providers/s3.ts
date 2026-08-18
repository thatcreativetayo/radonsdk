import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Amazon S3 — https://docs.aws.amazon.com/AmazonS3/latest/API/
 *
 * The reference S3-compatible adapter. Talks to the S3 REST API directly with
 * hand-rolled SigV4 signing (see `core/sigv4.ts`) — no `@aws-sdk/*` dependency.
 * Uses **virtual-hosted–style** addressing by default
 * (`https://<bucket>.s3.<region>.amazonaws.com/<key>`); set an `endpoint` to use
 * a path-style or S3-compatible gateway instead.
 *
 * Credentials: `accessKeyId` + `secretAccessKey` options, or
 * `RADON_S3_ACCESS_KEY_ID` / `RADON_S3_SECRET_ACCESS_KEY`. Bucket + region:
 * `bucket`/`region` options or `RADON_S3_BUCKET` / `RADON_S3_REGION`
 * (default region `us-east-1`). Optional temporary-credential `sessionToken`.
 *
 * Free tier — no Radon Pro license required.
 */
export class S3Provider extends S3CompatibleProvider {
  readonly name = "s3";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: {
    region: string;
    bucket: string;
    customEndpoint?: string;
  }): S3EndpointResolution {
    if (ctx.customEndpoint) {
      // Custom/S3-compatible gateway → path-style addressing.
      const base = ctx.customEndpoint.replace(/\/+$/, "");
      return { baseUrl: `${base}/${ctx.bucket}`, region: ctx.region };
    }
    // Virtual-hosted–style is the modern default for real AWS.
    return {
      baseUrl: `https://${ctx.bucket}.s3.${ctx.region}.amazonaws.com`,
      region: ctx.region,
    };
  }
}
