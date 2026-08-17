import { S3CompatibleProvider } from "../core/s3-core.js";
import { InvalidConfigError } from "../errors.js";
import type { S3EndpointResolution } from "../core/s3-core.js";

/**
 * Oracle Cloud Infrastructure Object Storage — S3 compatibility API.
 * https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm
 *
 * OCI uses **path-style** addressing against a namespaced regional endpoint:
 * `https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`. Set the
 * `namespace` (or a full `endpoint`) and a `region` such as `us-ashburn-1`.
 *
 * Credentials: a **Customer Secret Key** — `accessKeyId`/`secretAccessKey`
 * (`RADON_ORACLE_ACCESS_KEY_ID` / `RADON_ORACLE_SECRET_ACCESS_KEY`); `bucket`,
 * `region`, `namespace` via options or `RADON_ORACLE_*`.
 *
 * Pro tier — requires a Radon Pro license.
 */
export class OracleProvider extends S3CompatibleProvider {
  readonly name = "oracle";
  protected readonly defaultRegion = "us-ashburn-1";

  protected endpointFor(ctx: { region: string; bucket: string; customEndpoint?: string }): S3EndpointResolution {
    const region = ctx.region || this.defaultRegion;
    if (ctx.customEndpoint) {
      return { baseUrl: `${ctx.customEndpoint.replace(/\/+$/, "")}/${ctx.bucket}`, region };
    }
    const namespace = this.optionalCredential("namespace");
    if (!namespace) {
      throw new InvalidConfigError(
        "Oracle Object Storage needs a `namespace` (or `RADON_ORACLE_NAMESPACE`), or a full `endpoint`.",
      );
    }
    return {
      baseUrl: `https://${namespace}.compat.objectstorage.${region}.oraclecloud.com/${ctx.bucket}`,
      region,
    };
  }
}
