import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Filebase — https://docs.filebase.com/api-documentation/s3-compatible-api
 * (IPFS/Sia-backed, S3-compatible).
 *
 * Path-style against Filebase's S3 endpoint (`https://s3.filebase.com`), signing
 * region `us-east-1`. Objects are pinned to IPFS behind the scenes; the S3 API
 * surface is standard, so it inherits the whole implementation. The object's IPFS
 * CID is returned by Filebase in the upload response headers (surfaced in `raw`).
 *
 * Credentials: your Filebase `accessKeyId`/`secretAccessKey`
 * (`RADON_FILEBASE_ACCESS_KEY_ID` / `RADON_FILEBASE_SECRET_ACCESS_KEY`); `bucket`
 * / `RADON_FILEBASE_BUCKET`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class FilebaseProvider extends S3CompatibleProvider {
  readonly name = "filebase";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    const origin = ctx.customEndpoint
      ? ctx.customEndpoint.replace(/\/+$/, "")
      : "https://s3.filebase.com";
    return { baseUrl: `${origin}/${ctx.bucket}`, region: "us-east-1" };
  }
}
