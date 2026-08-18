import { describe, expect, it } from "vitest";
import { SessionManager, signJwt, verifyJwt, verifyToken } from "../src/index.js";
import { TokenInvalidError } from "../src/index.js";

const SECRET = "super-secret-value-for-tests";

describe("JWT sign/verify", () => {
  it("round-trips claims", () => {
    const token = signJwt({ sub: "user-1", role: "admin" }, SECRET);
    const claims = verifyJwt(token, SECRET);
    expect(claims.sub).toBe("user-1");
    expect(claims.role).toBe("admin");
  });

  it("rejects a tampered payload", () => {
    const token = signJwt({ sub: "user-1" }, SECRET);
    const [h, , s] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "admin" })).toString("base64url");
    const tampered = `${h}.${forged}.${s}`;
    expect(() => verifyJwt(tampered, SECRET)).toThrow(TokenInvalidError);
  });

  it("rejects a wrong secret", () => {
    const token = signJwt({ sub: "user-1" }, SECRET);
    expect(() => verifyJwt(token, "other-secret")).toThrow(TokenInvalidError);
  });

  it("rejects the 'none' algorithm (alg-swap guard)", () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    const payload = Buffer.from(JSON.stringify({ sub: "admin" })).toString("base64url");
    const forged = `${header}.${payload}.`;
    expect(() => verifyJwt(forged, SECRET)).toThrow(TokenInvalidError);
  });

  it("enforces expiry", () => {
    const token = signJwt(
      { sub: "u", iat: 1000, exp: 2000 },
      SECRET,
    );
    expect(() => verifyJwt(token, SECRET, { nowSec: 3000 })).toThrow(TokenInvalidError);
    // Within expiry, ok.
    const claims = verifyJwt(token, SECRET, { nowSec: 1500 });
    expect(claims.sub).toBe("u");
  });
});

describe("SessionManager", () => {
  it("issues a token with an expiry and verifies it", () => {
    let t = 1_000_000;
    const sm = new SessionManager({
      secret: SECRET,
      expiresInSec: 3600,
      nowSec: () => t,
    });
    const { token, expiresAt } = sm.issue("user-9", { claims: { plan: "pro" } });
    expect(expiresAt.getTime()).toBe((1_000_000 + 3600) * 1000);
    const claims = sm.verify(token);
    expect(claims.sub).toBe("user-9");
    expect(claims.plan).toBe("pro");
  });

  it("standalone verifyToken matches", () => {
    const sm = new SessionManager({ secret: SECRET });
    const { token } = sm.issue("abc");
    expect(verifyToken(token, SECRET).sub).toBe("abc");
  });

  it("requires a secret", () => {
    expect(() => new SessionManager({ secret: "" })).toThrow();
  });
});
