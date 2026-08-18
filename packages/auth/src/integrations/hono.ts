import type { Radon } from "../sdk/radon.js";
import {
  type HandlerOptions,
  type NormalizedRequest,
  type NormalizedResponse,
  extractToken,
  handleAuthRequest,
  parseCookies,
  serializeCookie,
} from "./core.js";

/**
 * Hono integration.
 *
 * `radonHono(auth)` returns a handler you mount on a wildcard route.
 * `requireAuth(auth)` is middleware guarding your own routes; it stores the
 * user on the context via `c.set("radonUser", user)`.
 *
 * @example
 * import { Hono } from "hono";
 * import { radonHono, requireAuth } from "@radonsdk/auth/integrations/hono";
 *
 * const app = new Hono();
 * app.all("/api/auth/*", radonHono(auth, { basePath: "/api/auth" }));
 * app.get("/me", requireAuth(auth), (c) => c.json(c.get("radonUser")));
 */

// Minimal structural Hono context.
interface HonoContext {
  req: { raw: Request; path: string };
  set(key: string, value: unknown): void;
  json(body: unknown, status?: number): Response;
  [key: string]: unknown;
}
type HonoHandler = (c: HonoContext, next: () => Promise<void>) => Promise<Response | void> | Response | void;

export interface HonoIntegrationOptions extends HandlerOptions {
  /** The path the auth handler is mounted at, e.g. "/api/auth". Stripped from the route. */
  basePath?: string;
}

/** All-in-one auth handler for a Hono wildcard route. */
export function radonHono(auth: Radon, options: HonoIntegrationOptions = {}): HonoHandler {
  const basePath = options.basePath ?? "";
  return async (c) => {
    const normalized = await requestToNormalized(c.req.raw, basePath, options.cookieName);
    const result = await handleAuthRequest(auth, normalized, options);
    return toResponse(result);
  };
}

/** Middleware requiring a valid session; sets `radonUser` on the context. */
export function requireAuth(auth: Radon, options: { cookieName?: string } = {}): HonoHandler {
  const cookieName = options.cookieName ?? "radon_session";
  return async (c, next) => {
    const token = tokenFromRequest(c.req.raw, cookieName);
    if (!token) return c.json({ error: "unauthenticated" }, 401);
    try {
      const user = await auth.getSessionUser(token);
      c.set("radonUser", user);
      c.set("radonUserId", (user as { id: string }).id);
      await next();
    } catch {
      return c.json({ error: "unauthenticated" }, 401);
    }
  };
}

// ─── Web Request/Response bridging (shared shape with Next) ────────────────

export async function requestToNormalized(
  request: Request,
  basePath: string,
  cookieName?: string,
): Promise<NormalizedRequest> {
  const url = new URL(request.url);
  let path = url.pathname;
  if (basePath && path.startsWith(basePath)) path = path.slice(basePath.length) || "/";

  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const query: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    if (!(key in query)) query[key] = value;
  });

  let body: Record<string, unknown> = {};
  if (request.method !== "GET" && request.method !== "HEAD") {
    body = await parseBody(request);
  }

  void cookieName;
  return { method: request.method, path, query, body, headers, cookies: parseCookies(headers["cookie"]) };
}

export function toResponse(result: NormalizedResponse): Response {
  const headers = new Headers();
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) headers.set(k, v);
  }
  if (result.cookies) {
    for (const dir of result.cookies) headers.append("Set-Cookie", serializeCookie(dir));
  }
  if (result.status === 302 && result.headers?.Location) {
    return new Response(null, { status: 302, headers });
  }
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(result.body ?? null), {
    status: result.status,
    headers,
  });
}

export function tokenFromRequest(request: Request, cookieName: string): string | null {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return extractToken({ headers, cookies: parseCookies(headers["cookie"]) }, cookieName);
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      return (await request.json()) as Record<string, unknown>;
    }
    if (
      type.includes("application/x-www-form-urlencoded") ||
      type.includes("multipart/form-data")
    ) {
      const form = await request.formData();
      const out: Record<string, unknown> = {};
      form.forEach((value, key) => {
        out[key] = typeof value === "string" ? value : value.name;
      });
      return out;
    }
  } catch {
    /* fall through to empty body */
  }
  return {};
}

// CSRF helpers (double-submit cookie) for your own state-changing endpoints.
export { issueCsrfToken, verifyCsrfToken, CSRF_COOKIE, CSRF_HEADER } from "./csrf.js";
