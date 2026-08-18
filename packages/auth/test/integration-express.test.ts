import { describe, expect, it } from "vitest";
import { Radon } from "../src/index.js";
import { MemoryAdapter } from "../src/adapters/memory.js";
import { radonExpress, requireAuth } from "../src/integrations/express.js";
import { FakeSender } from "./helpers.js";

/** Minimal fake Express req/res that captures what the handler writes. */
function fakeReqRes(init: {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
}) {
  const headers: Record<string, string | string[]> = {};
  const res = {
    statusCode: 200,
    jsonBody: undefined as unknown,
    redirectedTo: undefined as string | undefined,
    headers,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.jsonBody = body;
      return this;
    },
    send(body?: unknown) {
      this.jsonBody = body;
      return this;
    },
    redirect(url: string) {
      this.redirectedTo = url;
      this.statusCode = 302;
      return this;
    },
    setHeader(name: string, value: string | string[]) {
      headers[name] = value;
    },
    end() {},
  };
  const req = {
    method: init.method,
    path: init.path,
    url: init.path,
    query: init.query ?? {},
    body: init.body ?? {},
    headers: init.headers ?? {},
  } as Record<string, unknown>;
  return { req, res };
}

function makeAuth() {
  const adapter = new MemoryAdapter();
  const sender = new FakeSender();
  const auth = new Radon({
    adapter,
    session: { secret: "express-test-secret" },
    providers: {
      emailPassword: { sender, resetUrl: "https://app.test/reset" },
    },
  });
  return { auth, adapter, sender };
}

describe("Express integration", () => {
  it("handles signup and sets a session cookie", async () => {
    const { auth } = makeAuth();
    const handler = radonExpress(auth);
    const { req, res } = fakeReqRes({
      method: "POST",
      path: "/password/signup",
      body: { email: "e@b.com", password: "password123" },
    });

    await handler(req as never, res as never, () => {});

    expect(res.statusCode).toBe(200);
    expect((res.jsonBody as { user: { email: string } }).user.email).toBe("e@b.com");
    const setCookie = res.headers["Set-Cookie"];
    expect(Array.isArray(setCookie) ? setCookie.join() : setCookie).toContain(
      "radon_session=",
    );
  });

  it("returns 401 from /session without a cookie", async () => {
    const { auth } = makeAuth();
    const handler = radonExpress(auth);
    const { req, res } = fakeReqRes({ method: "GET", path: "/session" });
    await handler(req as never, res as never, () => {});
    expect(res.statusCode).toBe(401);
  });

  it("requireAuth blocks without a token and passes with one", async () => {
    const { auth } = makeAuth();
    const { user } = await auth.emailPassword.signup({
      email: "g@b.com",
      password: "password123",
    });
    const { token } = auth.createSessionToken(user.id);
    const guard = requireAuth(auth);

    // Blocked
    const blocked = fakeReqRes({ method: "GET", path: "/me" });
    let nextCalled = false;
    await guard(blocked.req as never, blocked.res as never, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(blocked.res.statusCode).toBe(401);

    // Allowed (Bearer token)
    const allowed = fakeReqRes({
      method: "GET",
      path: "/me",
      headers: { authorization: `Bearer ${token}` },
    });
    let passed = false;
    await guard(allowed.req as never, allowed.res as never, () => {
      passed = true;
    });
    expect(passed).toBe(true);
    expect((allowed.req as { radonUser?: { id: string } }).radonUser!.id).toBe(user.id);
  });

  it("maps a wrong-password login to 401", async () => {
    const { auth } = makeAuth();
    await auth.emailPassword.signup({ email: "w@b.com", password: "password123" });
    const handler = radonExpress(auth);
    const { req, res } = fakeReqRes({
      method: "POST",
      path: "/password/login",
      body: { email: "w@b.com", password: "wrongpass1" },
    });
    await handler(req as never, res as never, () => {});
    expect(res.statusCode).toBe(401);
    expect((res.jsonBody as { error: string }).error).toBe("invalid_credentials");
  });
});
