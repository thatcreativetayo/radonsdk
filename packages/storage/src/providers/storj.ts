import { S3CompatibleProvider } from "../core/s3-core.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Storj — https://docs.storj.io/dcs/api/s3/s3-compatible-gateway
 * (decentralized, S3-compatible via the Gateway-MT).
 *
 * Path-style against the hosted S3 gateway (`https://gateway.storjshare.io` by
 * default; override with `endpoint` for a self-hosted gateway). Storj signs with
 * region `us-east-1`.
 *
 * Credentials: your gateway `accessKeyId`/`secretAccessKey`
 * (`RADON_STORJ_ACCESS_KEY_ID` / `RADON_STORJ_SECRET_ACCESS_KEY`); `bucket` /
 * `RADON_STORJ_BUCKET`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class StorjProvider extends S3CompatibleProvider {
  readonly name = "storj";
  protected readonly defaultRegion = "us-east-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    const origin = ctx.customEndpoint
      ? ctx.customEndpoint.replace(/\/+$/, "")
      : "https://gateway.storjshare.io";
    return { baseUrl: `${origin}/${ctx.bucket}`, region: "us-east-1" };
  }
}
