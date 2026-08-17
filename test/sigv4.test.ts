import { describe, expect, it } from "vitest";
import { SigV4Signer, uriEncode, amzDates } from "../src/core/sigv4.js";

/**
 * Validated against Amazon's own published SigV4 test vectors:
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 *
 * These fixed credentials/date are the exact values in AWS's examples, so the
 * signatures below are the exact strings AWS documents. A mismatch here means
 * the signer is wrong — every S3-family adapter depends on it.
 */
const EXAMPLE_CREDS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const EXAMPLE_DATE = () => new Date("2013-05-24T00:00:00Z");

describe("SigV4 header signing (AWS GET Object example)", () => {
  it("produces AWS's documented signature and Authorization header", () => {
    const signer = new SigV4Signer({
      region: "us-east-1",
      service: "s3",
      credentials: EXAMPLE_CREDS,
      now: EXAMPLE_DATE,
    });

    const { headers } = signer.sign({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: { range: "bytes=0-9" },
    });

    // Empty-body payload hash is the AWS-documented constant.
    expect(headers["x-amz-content-sha256"]).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("SigV4 presigning (AWS query-string GET example)", () => {
  it("produces AWS's documented presigned URL", () => {
    const signer = new SigV4Signer({
      region: "us-east-1",
      service: "s3",
      credentials: EXAMPLE_CREDS,
      now: EXAMPLE_DATE,
    });

    const url = signer.presign({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      expiresIn: 86400,
    });

    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?" +
        "X-Amz-Algorithm=AWS4-HMAC-SHA256&" +
        "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&" +
        "X-Amz-Date=20130524T000000Z&" +
        "X-Amz-Expires=86400&" +
        "X-Amz-SignedHeaders=host&" +
        "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("folds extra signed query params (response-content-disposition) into the signature", () => {
    const signer = new SigV4Signer({
      region: "us-east-1",
      service: "s3",
      credentials: EXAMPLE_CREDS,
      now: EXAMPLE_DATE,
    });
    const url = signer.presign({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      expiresIn: 3600,
      query: { "response-content-disposition": 'attachment; filename="x.txt"' },
    });
    // The param is present and the signature is appended last.
    expect(url).toContain("response-content-disposition=");
    expect(url).toMatch(/&X-Amz-Signature=[0-9a-f]{64}$/);
  });
});

describe("uriEncode", () => {
  it("encodes reserved chars but preserves unreserved", () => {
    expect(uriEncode("a b")).toBe("a%20b"); // space, never "+"
    expect(uriEncode("hello-_.~")).toBe("hello-_.~"); // unreserved pass through
    expect(uriEncode("a/b")).toBe("a%2Fb"); // slash encoded by default
    expect(uriEncode("a/b", false)).toBe("a/b"); // slash preserved for paths
    expect(uriEncode("100%")).toBe("100%25");
  });

  it("encodes unicode as UTF-8 percent triplets", () => {
    expect(uriEncode("café")).toBe("caf%C3%A9");
  });
});

describe("amzDates", () => {
  it("formats amzDate and dateStamp", () => {
    const { amzDate, dateStamp } = amzDates(new Date("2026-01-02T03:04:05.678Z"));
    expect(amzDate).toBe("20260102T030405Z");
    expect(dateStamp).toBe("20260102");
  });
});
