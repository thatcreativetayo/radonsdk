import { describe, expect, it } from "vitest";
import { S3Provider } from "../../src/providers/s3.js";
import { ObjectNotFoundError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = {
  bucket: "test-bucket",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

const HOST = "https://test-bucket.s3.us-east-1.amazonaws.com";

describe("S3Provider.upload", () => {
  it("PUTs to the virtual-hosted URL with a SigV4 Authorization header and the body", async () => {
    const mock = new MockFetch([
      { url: "/photos/cat.png", method: "PUT", response: { status: 200, headers: { etag: '"abc123"' } } },
    ]);
    const s3 = new S3Provider(mockContext(mock, CREDS));

    const result = await s3.upload({ key: "photos/cat.png", body: Buffer.from([1, 2, 3, 4]) });

    expect(mock.last.url).toBe(`${HOST}/photos/cat.png`);
    expect(mock.last.method).toBe("PUT");
    expect(mock.last.headers["authorization"]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request/,
    );
    expect(mock.last.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(mock.last.headers["content-type"]).toBe("image/png");
    expect(mock.last.bodyBytes).toEqual(Buffer.from([1, 2, 3, 4]));

    expect(result.key).toBe("photos/cat.png");
    expect(result.etag).toBe("abc123");
    expect(result.size).toBe(4);
    expect(result.provider).toBe("s3");
  });

  it("sends user metadata and ACL as x-amz-* headers", async () => {
    const mock = new MockFetch([{ url: "/a.txt", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const s3 = new S3Provider(mockContext(mock, CREDS));
    await s3.upload({ key: "a.txt", body: "hi", acl: "public-read", metadata: { owner: "ada" } });
    expect(mock.last.headers["x-amz-acl"]).toBe("public-read");
    expect(mock.last.headers["x-amz-meta-owner"]).toBe("ada");
  });
});

describe("S3Provider.download / exists / getMetadata", () => {
  it("downloads object bytes", async () => {
    const mock = new MockFetch([
      { url: "/blob.bin", method: "GET", response: { bytes: Buffer.from([9, 8, 7]) } },
    ]);
    const s3 = new S3Provider(mockContext(mock, CREDS));
    const buf = await s3.download("blob.bin");
    expect(buf).toEqual(Buffer.from([9, 8, 7]));
    expect(mock.last.headers["authorization"]).toContain("AWS4-HMAC-SHA256");
  });

  it("exists is true on 200 and false on 404", async () => {
    const okMock = new MockFetch([{ url: "/there.txt", method: "HEAD", response: { status: 200 } }]);
    expect(await new S3Provider(mockContext(okMock, CREDS)).exists("there.txt")).toBe(true);

    const missMock = new MockFetch([{ url: "/gone.txt", method: "HEAD", response: { status: 404 } }]);
    expect(await new S3Provider(mockContext(missMock, CREDS)).exists("gone.txt")).toBe(false);
  });

  it("parses metadata from HEAD response headers", async () => {
    const mock = new MockFetch([
      {
        url: "/doc.pdf",
        method: "HEAD",
        response: {
          status: 200,
          headers: {
            "content-length": "2048",
            "content-type": "application/pdf",
            etag: '"deadbeef"',
            "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT",
            "x-amz-meta-author": "ada",
          },
        },
      },
    ]);
    const s3 = new S3Provider(mockContext(mock, CREDS));
    const meta = await s3.getMetadata("doc.pdf");
    expect(meta.size).toBe(2048);
    expect(meta.contentType).toBe("application/pdf");
    expect(meta.etag).toBe("deadbeef");
    expect(meta.metadata).toEqual({ author: "ada" });
  });

  it("getMetadata throws ObjectNotFoundError on 404", async () => {
    const mock = new MockFetch([{ url: "/nope", method: "HEAD", response: { status: 404 } }]);
    const s3 = new S3Provider(mockContext(mock, CREDS));
    await expect(s3.getMetadata("nope")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });
});

describe("S3Provider.getUrl", () => {
  it("returns a plain virtual-hosted URL for public GET", () => {
    const s3 = new S3Provider(mockContext(new MockFetch([]), CREDS));
    expect(s3.getUrl("photos/cat.png")).toBe(`${HOST}/photos/cat.png`);
  });

  it("returns a presigned URL for a signed GET", () => {
    const s3 = new S3Provider(mockContext(new MockFetch([]), CREDS));
    const url = s3.getUrl("photos/cat.png", { signed: true, expiresIn: 900 });
    expect(url).toContain(`${HOST}/photos/cat.png?`);
    expect(url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(url).toContain("X-Amz-Expires=900");
    expect(url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/);
  });

  it("adds response-content-disposition for a download URL", () => {
    const s3 = new S3Provider(mockContext(new MockFetch([]), CREDS));
    const url = s3.getUrl("a.txt", { signed: true, download: "report.txt" });
    expect(decodeURIComponent(url)).toContain('response-content-disposition=attachment; filename="report.txt"');
  });
});

describe("S3Provider.list", () => {
  it("parses ListBucketResult XML into objects, prefixes, and a cursor", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <Name>test-bucket</Name>
        <Prefix>photos/</Prefix>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>TOKEN123</NextContinuationToken>
        <Contents>
          <Key>photos/a.jpg</Key>
          <LastModified>2026-01-01T00:00:00.000Z</LastModified>
          <ETag>&quot;etaga&quot;</ETag>
          <Size>1024</Size>
        </Contents>
        <Contents>
          <Key>photos/b.jpg</Key>
          <LastModified>2026-01-02T00:00:00.000Z</LastModified>
          <ETag>&quot;etagb&quot;</ETag>
          <Size>2048</Size>
        </Contents>
        <CommonPrefixes><Prefix>photos/sub/</Prefix></CommonPrefixes>
      </ListBucketResult>`;
    const mock = new MockFetch([{ url: "list-type=2", method: "GET", response: { text: xml } }]);
    const s3 = new S3Provider(mockContext(mock, CREDS));

    const result = await s3.list("photos/", { limit: 2, delimiter: "/" });
    expect(mock.last.url).toContain("list-type=2");
    expect(mock.last.url).toContain("prefix=photos%2F");
    expect(mock.last.url).toContain("max-keys=2");
    expect(mock.last.url).toContain("delimiter=%2F");

    expect(result.objects).toHaveLength(2);
    expect(result.objects[0]).toMatchObject({ key: "photos/a.jpg", size: 1024, etag: "etaga" });
    expect(result.prefixes).toEqual(["photos/sub/"]);
    expect(result.hasMore).toBe(true);
    expect(result.cursor).toBe("TOKEN123");
  });
});

describe("S3Provider multipart upload", () => {
  it("initiates, uploads parts, and completes", async () => {
    const initXml = `<InitiateMultipartUploadResult><Bucket>test-bucket</Bucket><Key>big.bin</Key><UploadId>UPLOAD-1</UploadId></InitiateMultipartUploadResult>`;
    const completeXml = `<CompleteMultipartUploadResult><Location>${HOST}/big.bin</Location><Key>big.bin</Key><ETag>&quot;final-etag&quot;</ETag></CompleteMultipartUploadResult>`;
    const mock = new MockFetch([
      { url: "?uploads", method: "POST", response: { text: initXml } },
      { url: "partNumber=1", method: "PUT", response: { headers: { etag: '"part1"' } } },
      { url: "partNumber=2", method: "PUT", response: { headers: { etag: '"part2"' } } },
      { url: "uploadId=UPLOAD-1", method: "POST", response: { text: completeXml } },
    ]);
    const s3 = new S3Provider(mockContext(mock, CREDS));

    const upload = await s3.createMultipartUpload("big.bin", { contentType: "application/octet-stream" });
    expect(upload.uploadId).toBe("UPLOAD-1");

    const p1 = await s3.uploadPart(upload, 1, Buffer.alloc(5, 1));
    const p2 = await s3.uploadPart(upload, 2, Buffer.alloc(5, 2));
    expect(p1.etag).toBe("part1");
    expect(p2.etag).toBe("part2");

    const result = await s3.completeMultipartUpload(upload, [p1, p2]);
    expect(result.etag).toBe("final-etag");

    // The completion body is the CompleteMultipartUpload XML with ordered parts.
    const completeReq = mock.requests.find((r) => r.method === "POST" && r.url.includes("uploadId=UPLOAD-1"));
    expect(completeReq?.body).toContain("<PartNumber>1</PartNumber>");
    expect(completeReq?.body).toContain("<PartNumber>2</PartNumber>");
    expect(completeReq?.body).toContain("part1");
  });
});

describe("S3Provider path-style (custom endpoint)", () => {
  it("addresses the bucket in the path for an S3-compatible gateway", async () => {
    const mock = new MockFetch([{ url: "/a.txt", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const s3 = new S3Provider(mockContext(mock, { ...CREDS, endpoint: "https://minio.local:9000" }));
    await s3.upload({ key: "a.txt", body: "x" });
    expect(mock.last.url).toBe("https://minio.local:9000/test-bucket/a.txt");
  });
});
