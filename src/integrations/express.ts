import type { Radon } from "../sdk/radon.js";
import {
  type HandlerOptions,
  type NormalizedRequest,
  extractToken,
  handleAuthRequest,
  parseCookies,
  serializeCookie,
} from "./core.js";

/**
 * Express integration.
 *
 * `radonExpress(auth)` returns a router-style middleware handling all auth
 * routes under its mount point. `requireAuth(auth)` guards your own routes.
 *
 * @example
 * import express from "express";
 * import { radonExpress, requireAuth } from "@radonsdk/auth/integrations/express";
 *
 * const app = express();
 * app.use(express.json());
 * app.use("/api/auth", radonExpress(auth));
 * app.get("/me", requireAuth(auth), (req, res) => res.json(req.radonUser));
 */

// Minimal structural types so we don't depend on @types/express.
interface ExpressReq {
  method: string;
  /** Path relative to the mount point. */
  path: string;
  url: string;
  query: Record<string, unknown>;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}
interface ExpressRes {
  status(code: number): ExpressRes;
  json(body: unknown): unknown;
  send(body?: unknown): unknown;
  redirect(url: string): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(): unknown;
}
type ExpressNext = (err?: unknown) => void;
type ExpressHandler = (req: ExpressReq, res: ExpressRes, next: ExpressNext) => unknown;

export interface ExpressIntegrationOptions extends HandlerOptions {}

/** All-in-one auth handler to mount under a base path. */
export function radonExpress(
  auth: Radon,
  options: ExpressIntegrationOptions = {},
): ExpressHandler {
  const cookieName = options.cookieName ?? "radon_session";
  return async (req, res, next) => {
    try {
      const normalized = toNormalized(req, cookieName);
      const result = await handleAuthRequest(auth, normalized, options);

      if (result.cookies) {
        res.setHeader("Set-Cookie", result.cookies.map(serializeCookie));
      }
      if (result.headers) {
        for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
      }
      if (result.status === 302 && result.headers?.Location) {
        res.redirect(result.headers.Location);
        return;
      }
      res.status(result.status).json(result.body);
    } catch (err) {
      next(err);
    }
  };
}

/** Middleware that requires a valid session; attaches `req.radonUser`. */
export function requireAuth(
  auth: Radon,
  options: { cookieName?: string } = {},
): ExpressHandler {
  const cookieName = options.cookieName ?? "radon_session";
  return async (req, res, next) => {
    const token = extractToken(
      { headers: flattenHeaders(req.headers), cookies: parseCookies(cookieHeader(req)) },
      cookieName,
    );
    if (!token) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }
    try {
      req.radonUser = await auth.getSessionUser(token);
      req.radonUserId = (req.radonUser as { id: string }).id;
      next();
    } catch {
      res.status(401).json({ error: "unauthenticated" });
    }
  };
}

/** Optional-auth middleware: attaches `req.radonUser` if present, never blocks. */
export function withAuth(
  auth: Radon,
  options: { cookieName?: string } = {},
): ExpressHandler {
  const cookieName = options.cookieName ?? "radon_session";
  return async (req, _res, next) => {
    const token = extractToken(
      { headers: flattenHeaders(req.headers), cookies: parseCookies(cookieHeader(req)) },
      cookieName,
    );
    if (token) {
      try {
        req.radonUser = await auth.getSessionUser(token);
        req.radonUserId = (req.radonUser as { id: string }).id;
      } catch {
        /* ignore — leave unauthenticated */
      }
    }
    next();
  };
}

function toNormalized(req: ExpressReq, cookieName: string): NormalizedRequest {
  const headers = flattenHeaders(req.headers);
  return {
    method: req.method,
    path: req.path || pathFromUrl(req.url),
    query: stringifyQuery(req.query),
    body: (req.body as Record<string, unknown>) ?? {},
    headers,
    cookies: parseCookies(headers["cookie"]),
  };
}

function flattenHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function cookieHeader(req: ExpressReq): string | undefined {
  const c = req.headers["cookie"];
  return Array.isArray(c) ? c.join("; ") : c;
}

function stringifyQuery(query: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) {
    if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
  }
  return out;
}

function pathFromUrl(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

// CSRF helpers (double-submit cookie) for your own state-changing endpoints.
export { issueCsrfToken, verifyCsrfToken, CSRF_COOKIE, CSRF_HEADER } from "./csrf.js";
