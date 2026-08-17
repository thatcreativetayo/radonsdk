import { describe, expect, it } from "vitest";
import { MockFetch, mockContext } from "../mock-fetch.js";
import { AzureProvider } from "../../src/providers/azure.js";
import { AlibabaProvider } from "../../src/providers/alibaba.js";
import { BunnyProvider } from "../../src/providers/bunny.js";
import { CloudinaryProvider } from "../../src/providers/cloudinary.js";

describe("AzureProvider", () => {
  const CREDS = {
    account: "myaccount",
    // base64("secret-key") — Shared Key wants a base64 account key.
    accountKey: Buffer.from("secret-key").toString("base64"),
    bucket: "media",
  };
  const HOST = "https://myaccount.blob.core.windows.net/media";

  it("PUTs a block blob with SharedKey auth and the required x-ms headers", async () => {
    const mock = new MockFetch([{ url: "/media/a.png", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const azure = new AzureProvider(mockContext(mock, CREDS));
    await azure.upload({ key: "a.png", body: Buffer.from([1, 2, 3]) });

    expect(mock.last.url).toBe(`${HOST}/a.png`);
    expect(mock.last.headers["authorization"]).toMatch(/^SharedKey myaccount:.+/);
    expect(mock.last.headers["x-ms-blob-type"]).toBe("BlockBlob");
    expect(mock.last.headers["x-ms-version"]).toBeTruthy();
    expect(mock.last.headers["x-ms-date"]).toBeTruthy();
  });

  it("builds a SAS signed URL with a signature", () => {
    const azure = new AzureProvider(mockContext(new MockFetch([]), CREDS));
    const url = azure.getUrl("a.png", { signed: true, expiresIn: 600 });
    expect(url).toContain(`${HOST}/a.png?`);
    expect(url).toContain("sv=");
    expect(url).toContain("sig=");
    expect(url).toContain("se=");
  });

  it("returns the plain blob URL for public GET", () => {
    const azure = new AzureProvider(mockContext(new MockFetch([]), CREDS));
    expect(azure.getUrl("a.png")).toBe(`${HOST}/a.png`);
  });

  it("parses blob listing XML", async () => {
    const xml = `<EnumerationResults><Blobs>
      <Blob><Name>a.png</Name><Properties><Content-Length>10</Content-Length><Etag>"e1"</Etag></Properties></Blob>
      <Blob><Name>b.png</Name><Properties><Content-Length>20</Content-Length><Etag>"e2"</Etag></Properties></Blob>
    </Blobs><NextMarker></NextMarker></EnumerationResults>`;
    const mock = new MockFetch([{ url: "comp=list", method: "GET", response: { text: xml } }]);
    const azure = new AzureProvider(mockContext(mock, CREDS));
    const result = await azure.list();
    expect(result.objects.map((o) => o.key)).toEqual(["a.png", "b.png"]);
    expect(result.objects[0]!.size).toBe(10);
  });
});

describe("AlibabaProvider (OSS V1 signature)", () => {
  const CREDS = {
    accessKeyId: "LTAI-test",
    secretAccessKey: "oss-secret",
    bucket: "bkt",
    region: "cn-hangzhou",
  };
  const HOST = "https://bkt.oss-cn-hangzhou.aliyuncs.com";

  it("PUTs to the virtual-hosted OSS endpoint with an OSS Authorization header", async () => {
    const mock = new MockFetch([{ url: "/photo.jpg", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const oss = new AlibabaProvider(mockContext(mock, CREDS));
    await oss.upload({ key: "photo.jpg", body: "data" });

    expect(mock.last.url).toBe(`${HOST}/photo.jpg`);
    expect(mock.last.headers["authorization"]).toMatch(/^OSS LTAI-test:.+/);
    expect(mock.last.headers["date"]).toBeTruthy();
  });

  it("accepts a region already prefixed with oss-", async () => {
    const mock = new MockFetch([{ url: "/x", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const oss = new AlibabaProvider(mockContext(mock, { ...CREDS, region: "oss-us-west-1" }));
    await oss.upload({ key: "x", body: "y" });
    expect(mock.last.url).toBe("https://bkt.oss-us-west-1.aliyuncs.com/x");
  });

  it("builds a V1 query-signed URL", () => {
    const oss = new AlibabaProvider(mockContext(new MockFetch([]), CREDS));
    const url = oss.getUrl("photo.jpg", { signed: true, expiresIn: 300 });
    expect(url).toContain(`${HOST}/photo.jpg?`);
    expect(url).toContain("OSSAccessKeyId=LTAI-test");
    expect(url).toContain("Expires=");
    expect(url).toContain("Signature=");
  });

  it("parses OSS list XML (S3-shaped)", async () => {
    const xml = `<ListBucketResult>
      <Contents><Key>a.txt</Key><Size>5</Size><ETag>"e1"</ETag></Contents>
      <IsTruncated>false</IsTruncated>
    </ListBucketResult>`;
    const mock = new MockFetch([{ url: "aliyuncs.com", method: "GET", response: { text: xml } }]);
    const oss = new AlibabaProvider(mockContext(mock, CREDS));
    const result = await oss.list();
    expect(result.objects).toEqual([{ key: "a.txt", size: 5, etag: "e1", lastModified: undefined }]);
  });
});

describe("BunnyProvider", () => {
  const CREDS = { bucket: "myzone", accessKey: "zone-password", publicUrl: "https://cdn.b-cdn.net" };

  it("PUTs to the storage zone with the AccessKey header", async () => {
    const mock = new MockFetch([{ url: "/myzone/a.txt", method: "PUT", response: { json: {} } }]);
    const bunny = new BunnyProvider(mockContext(mock, CREDS));
    const result = await bunny.upload({ key: "a.txt", body: "hi" });
    expect(mock.last.url).toBe("https://storage.bunnycdn.com/myzone/a.txt");
    expect(mock.last.headers["accesskey"]).toBe("zone-password");
    expect(result.url).toBe("https://cdn.b-cdn.net/a.txt");
  });

  it("uses a regional storage host when region is set", async () => {
    const mock = new MockFetch([{ url: "/myzone/a.txt", method: "PUT", response: { json: {} } }]);
    const bunny = new BunnyProvider(mockContext(mock, { ...CREDS, region: "ny" }));
    await bunny.upload({ key: "a.txt", body: "hi" });
    expect(mock.last.url).toBe("https://ny.storage.bunnycdn.com/myzone/a.txt");
  });

  it("returns a public CDN URL, and a token-signed URL when tokenKey is set", () => {
    const publicBunny = new BunnyProvider(mockContext(new MockFetch([]), CREDS));
    expect(publicBunny.getUrl("a/b.txt")).toBe("https://cdn.b-cdn.net/a/b.txt");

    const signedBunny = new BunnyProvider(mockContext(new MockFetch([]), { ...CREDS, tokenKey: "secret" }));
    const url = signedBunny.getUrl("a/b.txt", { signed: true, expiresIn: 60 });
    expect(url).toContain("token=");
    expect(url).toContain("expires=");
  });

  it("finds an object by listing its parent directory", async () => {
    const mock = new MockFetch([
      {
        url: "/myzone/",
        method: "GET",
        response: {
          json: [
            { ObjectName: "a.txt", Length: 2, IsDirectory: false, ContentType: "text/plain" },
            { ObjectName: "sub", IsDirectory: true },
          ],
        },
      },
    ]);
    const bunny = new BunnyProvider(mockContext(mock, CREDS));
    expect(await bunny.exists("a.txt")).toBe(true);
    const meta = await bunny.getMetadata("a.txt");
    expect(meta.size).toBe(2);
  });
});

describe("CloudinaryProvider", () => {
  const CREDS = { cloudName: "demo", apiKey: "key123", apiSecret: "secret123" };

  it("uploads via a signed multipart POST", async () => {
    const mock = new MockFetch([
      {
        url: "/demo/image/upload",
        method: "POST",
        response: { json: { public_id: "folder/pic", secure_url: "https://res.cloudinary.com/demo/image/upload/folder/pic", bytes: 3 } },
      },
    ]);
    const cloudinary = new CloudinaryProvider(mockContext(mock, CREDS));
    const result = await cloudinary.upload({ key: "folder/pic.jpg", body: Buffer.from([1, 2, 3]) });

    expect(mock.last.headers["content-type"]).toContain("multipart/form-data; boundary=");
    expect(mock.last.body).toContain('name="signature"');
    expect(mock.last.body).toContain('name="api_key"');
    expect(result.key).toBe("folder/pic.jpg");
  });

  it("builds public and signed delivery URLs", () => {
    const cloudinary = new CloudinaryProvider(mockContext(new MockFetch([]), CREDS));
    expect(cloudinary.getUrl("folder/pic.jpg")).toBe(
      "https://res.cloudinary.com/demo/image/upload/folder%2Fpic",
    );
    const signed = cloudinary.getUrl("folder/pic.jpg", { signed: true });
    expect(signed).toMatch(/\/image\/upload\/s--[A-Za-z0-9_-]{8}--\//);
  });
});
