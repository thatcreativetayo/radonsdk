import { describe, expect, it } from "vitest";
import { bodyToString, header, hmac, safeEqual, verifyHmac } from "../src/core/signature.js";

describe("hmac", () => {
  it("computes a stable hex HMAC-SHA256", () => {
    const sig = hmac("sha256", "secret", "payload", "hex");
    // SHA-256 → 32 bytes → 64 hex chars.
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic: same inputs → same output.
    expect(hmac("sha256", "secret", "payload", "hex")).toBe(sig);
  });

  it("supports base64 encoding", () => {
    const hex = hmac("sha256", "k", "m", "hex");
    const b64 = hmac("sha256", "k", "m", "base64");
    expect(Buffer.from(b64, "base64").toString("hex")).toBe(hex);
  });
});

describe("safeEqual", () => {
  it("returns true for equal strings", () => {
    expect(safeEqual("abc123", "abc123")).toBe(true);
  });

  it("returns false for different strings", () => {
    expect(safeEqual("abc123", "abc124")).toBe(false);
  });

  it("returns false (never throws) for length mismatch", () => {
    expect(safeEqual("abc", "abcdef")).toBe(false);
  });
});

describe("verifyHmac", () => {
  it("verifies a correct signature", () => {
    const payload = '{"event":"charge.success"}';
    const signature = hmac("sha256", "whsec_test", payload);
    expect(verifyHmac({ algorithm: "sha256", secret: "whsec_test", payload, signature })).toBe(true);
  });

  it("rejects a tampered payload", () => {
    const signature = hmac("sha256", "whsec_test", "original");
    expect(verifyHmac({ algorithm: "sha256", secret: "whsec_test", payload: "tampered", signature })).toBe(
      false,
    );
  });

  it("trims whitespace on the provided signature", () => {
    const payload = "body";
    const signature = hmac("sha256", "s", payload);
    expect(verifyHmac({ algorithm: "sha256", secret: "s", payload, signature: `  ${signature}  ` })).toBe(
      true,
    );
  });
});

describe("header", () => {
  it("reads headers case-insensitively", () => {
    const headers = { "Stripe-Signature": "t=1,v1=abc" };
    expect(header(headers, "stripe-signature")).toBe("t=1,v1=abc");
  });

  it("collapses array header values to the first", () => {
    expect(header({ "x-sig": ["a", "b"] }, "x-sig")).toBe("a");
  });

  it("returns undefined for a missing header", () => {
    expect(header({}, "x-sig")).toBeUndefined();
  });
});

describe("bodyToString", () => {
  it("passes strings through", () => {
    expect(bodyToString("hello")).toBe("hello");
  });

  it("decodes Buffers as utf8", () => {
    expect(bodyToString(Buffer.from("héllo", "utf8"))).toBe("héllo");
  });
});
