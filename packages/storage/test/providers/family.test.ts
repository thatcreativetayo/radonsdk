import { describe, expect, it } from "vitest";
import { MockFetch, mockContext } from "../mock-fetch.js";
import { WasabiProvider } from "../../src/providers/wasabi.js";
import { SpacesProvider } from "../../src/providers/spaces.js";
import { MinioProvider } from "../../src/providers/minio.js";
import { BackblazeProvider } from "../../src/providers/backblaze.js";
import { LinodeProvider } from "../../src/providers/linode.js";
import { VultrProvider } from "../../src/providers/vultr.js";
import { IbmProvider } from "../../src/providers/ibm.js";
import { OracleProvider } from "../../src/providers/oracle.js";
import { ScalewayProvider } from "../../src/providers/scaleway.js";
import { CephProvider } from "../../src/providers/ceph.js";
import { StorjProvider } from "../../src/providers/storj.js";
import { FilebaseProvider } from "../../src/providers/filebase.js";
import { TigrisProvider } from "../../src/providers/tigris.js";
import { SeaweedFsProvider } from "../../src/providers/seaweedfs.js";
import { GcsProvider } from "../../src/providers/gcs.js";
import type { ProviderContext } from "../../src/core/provider.js";
import type { S3CompatibleProvider } from "../../src/core/s3-core.js";

const KEYS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

type Ctor = new (ctx: ProviderContext) => S3CompatibleProvider;

/**
 * Every S3-compatible adapter reduces to a different endpoint + signing region;
 * this table asserts each one PUTs to the URL its docs specify and signs SigV4
 * with the right region. If an `endpointFor` is wrong, exactly one row fails.
 */
const CASES: {
  name: string;
  Provider: Ctor;
  options: Record<string, unknown>;
  expectedUrl: string;
  signingRegion: string;
}[] = [
  {
    name: "wasabi",
    Provider: WasabiProvider,
    options: { ...KEYS, bucket: "b", region: "us-east-2" },
    expectedUrl: "https://b.s3.us-east-2.wasabisys.com/k.txt",
    signingRegion: "us-east-2",
  },
  {
    name: "spaces",
    Provider: SpacesProvider,
    options: { ...KEYS, bucket: "b", region: "nyc3" },
    expectedUrl: "https://b.nyc3.digitaloceanspaces.com/k.txt",
    signingRegion: "nyc3",
  },
  {
    name: "minio",
    Provider: MinioProvider,
    options: { ...KEYS, bucket: "b", endpoint: "https://minio.local:9000" },
    expectedUrl: "https://minio.local:9000/b/k.txt",
    signingRegion: "us-east-1",
  },
  {
    name: "backblaze",
    Provider: BackblazeProvider,
    options: { ...KEYS, bucket: "b", region: "us-west-004" },
    expectedUrl: "https://b.s3.us-west-004.backblazeb2.com/k.txt",
    signingRegion: "us-west-004",
  },
  {
    name: "linode",
    Provider: LinodeProvider,
    options: { ...KEYS, bucket: "b", region: "eu-central-1" },
    expectedUrl: "https://b.eu-central-1.linodeobjects.com/k.txt",
    signingRegion: "eu-central-1",
  },
  {
    name: "vultr",
    Provider: VultrProvider,
    options: { ...KEYS, bucket: "b", region: "sjc1" },
    expectedUrl: "https://b.sjc1.vultrobjects.com/k.txt",
    signingRegion: "us-east-1", // Vultr signs us-east-1 regardless of host region
  },
  {
    name: "ibm",
    Provider: IbmProvider,
    options: { ...KEYS, bucket: "b", endpoint: "https://s3.us-south.cloud-object-storage.appdomain.cloud" },
    expectedUrl: "https://s3.us-south.cloud-object-storage.appdomain.cloud/b/k.txt",
    signingRegion: "us-south",
  },
  {
    name: "oracle",
    Provider: OracleProvider,
    options: { ...KEYS, bucket: "b", namespace: "myns", region: "us-ashburn-1" },
    expectedUrl: "https://myns.compat.objectstorage.us-ashburn-1.oraclecloud.com/b/k.txt",
    signingRegion: "us-ashburn-1",
  },
  {
    name: "scaleway",
    Provider: ScalewayProvider,
    options: { ...KEYS, bucket: "b", region: "fr-par" },
    expectedUrl: "https://b.s3.fr-par.scw.cloud/k.txt",
    signingRegion: "fr-par",
  },
  {
    name: "ceph",
    Provider: CephProvider,
    options: { ...KEYS, bucket: "b", endpoint: "https://rgw.local" },
    expectedUrl: "https://rgw.local/b/k.txt",
    signingRegion: "us-east-1",
  },
  {
    name: "storj",
    Provider: StorjProvider,
    options: { ...KEYS, bucket: "b" },
    expectedUrl: "https://gateway.storjshare.io/b/k.txt",
    signingRegion: "us-east-1",
  },
  {
    name: "filebase",
    Provider: FilebaseProvider,
    options: { ...KEYS, bucket: "b" },
    expectedUrl: "https://s3.filebase.com/b/k.txt",
    signingRegion: "us-east-1",
  },
  {
    name: "tigris",
    Provider: TigrisProvider,
    options: { ...KEYS, bucket: "b" },
    expectedUrl: "https://t3.storage.dev/b/k.txt",
    signingRegion: "auto",
  },
  {
    name: "seaweedfs",
    Provider: SeaweedFsProvider,
    options: { ...KEYS, bucket: "b", endpoint: "http://seaweed.local:8333" },
    expectedUrl: "http://seaweed.local:8333/b/k.txt",
    signingRegion: "us-east-1",
  },
  {
    name: "gcs",
    Provider: GcsProvider,
    options: { ...KEYS, bucket: "b" },
    expectedUrl: "https://storage.googleapis.com/b/k.txt",
    signingRegion: "auto",
  },
];

describe("S3-compatible provider family", () => {
  for (const c of CASES) {
    it(`${c.name}: PUTs to the right endpoint and signs SigV4 for region ${c.signingRegion}`, async () => {
      const mock = new MockFetch([{ url: "/k.txt", method: "PUT", response: { headers: { etag: '"e"' } } }]);
      const provider = new c.Provider(mockContext(mock, c.options));

      const result = await provider.upload({ key: "k.txt", body: "hello" });

      expect(mock.last.url).toBe(c.expectedUrl);
      expect(mock.last.method).toBe("PUT");
      expect(mock.last.headers["authorization"]).toContain(
        `/${c.signingRegion}/s3/aws4_request`,
      );
      expect(mock.last.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
      expect(result.provider).toBe(c.name);
    });

    it(`${c.name}: presigns a signed GET URL`, () => {
      const provider = new c.Provider(mockContext(new MockFetch([]), c.options));
      const url = provider.getUrl("k.txt", { signed: true }) as string;
      expect(url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
      expect(url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/);
    });
  }
});
