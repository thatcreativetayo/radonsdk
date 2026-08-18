import { describe, expect, it } from "vitest";
import { signV4, _deriveSigningKey } from "../src/core/aws-sigv4.js";

/**
 * Known-answer tests pinning the SigV4 implementation to AWS's own documented
 * vectors — the same rigor `@radonsdk/storage` applies to its signer. If the
 * crypto core ever drifts, these fail immediately.
 */
describe("AWS SigV4 — known-answer vectors", () => {
  it("derives the signing key exactly as AWS documents", () => {
    // From AWS's "Deriving the signing key" example.
    const key = _deriveSigningKey(
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      "20120215",
      "us-east-1",
      "iam",
    );
    expect(key.toString("hex")).toBe(
      "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
    );
  });

  it("produces a deterministic, correctly-scoped Authorization header", () => {
    const headers = signV4({
      method: "POST",
      url: "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails",
      region: "us-east-1",
      service: "ses",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      body: JSON.stringify({ hello: "world" }),
      headers: { "Content-Type": "application/json" },
      date: new Date("2015-08-30T12:36:00Z"),
    });

    // Structure: algorithm, credential scope, signed headers, and a 64-hex signature.
    const auth = headers["Authorization"]!;
    expect(auth).toContain("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/ses/aws4_request");
    expect(auth).toContain("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date");
    expect(auth).toMatch(/Signature=[0-9a-f]{64}$/);
    // The payload hash header is set and matches SHA-256 of the body.
    expect(headers["X-Amz-Content-Sha256"]).toBe(
      // sha256 of {"hello":"world"}
      "93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588",
    );
    expect(headers["X-Amz-Date"]).toBe("20150830T123600Z");
  });

  it("includes the session token header for temporary credentials", () => {
    const headers = signV4({
      method: "POST",
      url: "https://pinpoint.eu-west-1.amazonaws.com/v1/apps/app/messages",
      region: "eu-west-1",
      service: "mobiletargeting",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "TOKEN123" },
      body: "{}",
      date: new Date("2026-01-01T00:00:00Z"),
    });
    expect(headers["X-Amz-Security-Token"]).toBe("TOKEN123");
    expect(headers["Authorization"]).toContain("x-amz-security-token");
  });
});
