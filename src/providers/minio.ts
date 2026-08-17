import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * MinIO — https://min.io/docs/minio/linux/developers/ (self-hosted, S3-compatible).
 *
 * MinIO is self-hosted, so it always needs an `endpoint` (your server's URL) and
 * uses **path-style** addressing (`<endpoint>/<bucket>/<key>`). Region defaults
 * to `us-east-1` (MinIO's default) but is only used for signing.
 *
 * Credentials: `accessKeyId`/`secretAccessKey` (your MinIO access + secret keys)
 * or `RADON_MINIO_ACCESS_KEY_ID` / `RADON_MINIO_SECRET_ACCESS_KEY`. Endpoint +
 * bucket: `endpoint`/`bucket` options or `RADON_MINIO_ENDPOINT` / `RADON_MINIO_BUCKET`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class MinioProvider extends S3CompatibleProvider {
  readonly name = "minio";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    if (!ctx.customEndpoint) {
      throw new InvalidConfigError(
        "MinIO needs an endpoint: set `endpoint` (or `RADON_MINIO_ENDPOINT`) to your MinIO server URL.",
      );
    }
    return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region: ctx.region };
  }
}
