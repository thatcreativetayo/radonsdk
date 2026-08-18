import { describe, expect, it } from "vitest";
import { R2Provider } from "../../src/providers/r2.js";
import { InvalidConfigError } from "../../src/errors.js";
import { MockFetch, mockContext } from "../mock-fetch.js";

const CREDS = {
  bucket: "assets",
  accountId: "abc123account",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

const HOST = "https://abc123account.r2.cloudflarestorage.com/assets";

describe("R2Provider", () => {
  it("uses path-style addressing against the account endpoint and signs with region 'auto'", async () => {
    const mock = new MockFetch([{ url: "/file.txt", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const r2 = new R2Provider(mockContext(mock, CREDS));

    await r2.upload({ key: "file.txt", body: "hello" });

    expect(mock.last.url).toBe(`${HOST}/file.txt`);
    expect(mock.last.headers["authorization"]).toMatch(
      /Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/auto\/s3\/aws4_request/,
    );
  });

  it("presigns URLs with the auto region", () => {
    const r2 = new R2Provider(mockContext(new MockFetch([]), CREDS));
    const url = r2.getUrl("file.txt", { signed: true });
    expect(url).toContain(`${HOST}/file.txt?`);
    expect(url).toContain("X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F");
    expect(decodeURIComponent(url)).toContain("/auto/s3/aws4_request");
    expect(url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/);
  });

  it("builds public URLs from a configured publicUrl (r2.dev / custom domain)", () => {
    const r2 = new R2Provider(
      mockContext(new MockFetch([]), { ...CREDS, publicUrl: "https://cdn.example.com" }),
    );
    expect(r2.getUrl("a/b.png")).toBe("https://cdn.example.com/a/b.png");
  });

  it("requires an account id (or endpoint)", async () => {
    const mock = new MockFetch([{ url: "/x", method: "PUT", response: {} }]);
    const { accountId, ...noAccount } = CREDS;
    void accountId;
    const r2 = new R2Provider(mockContext(mock, noAccount));
    await expect(r2.upload({ key: "x", body: "y" })).rejects.toBeInstanceOf(InvalidConfigError);
  });

  it("accepts a full custom endpoint override", async () => {
    const mock = new MockFetch([{ url: "/x.txt", method: "PUT", response: { headers: { etag: '"e"' } } }]);
    const r2 = new R2Provider(
      mockContext(mock, { ...CREDS, endpoint: "https://custom.r2.example.com" }),
    );
    await r2.upload({ key: "x.txt", body: "z" });
    expect(mock.last.url).toBe("https://custom.r2.example.com/assets/x.txt");
  });
});
