import type { Radon } from "../../sdk/radon.js";
import {
  type HandlerOptions,
  type NormalizedRequest,
  extractToken,
  handleAuthRequest,
  parseCookies,
  serializeCookie,
} from "../../integrations/core.js";

/**
 * Koa integration.
 *
 * `radonKoa(auth)` returns Koa middleware handling all auth routes.
 * `requireAuth(auth)` guards your own routes (sets `ctx.state.user`).
 * Body parsing: expects a body parser (e.g. `koa-bodyparser`) upstream so
 * `ctx.request.body` is populated for POST routes.
 *
 * @example
 * import Koa from "koa";
 * import bodyParser from "koa-bodyparser";
 * import mount from "koa-mount";
 * import { radonKoa, requireAuth } from "@radonsdk/auth/pro/integrations/koa";
 *
 * const app = new Koa();
 * app.use(bodyParser());
 * app.use(mount("/api/auth", radonKoa(auth)));
 */

interface KoaRequest {
  method: string;
  path: string;
  url: string;
  query: Record<string, string | string[] | undefined>;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}
interface KoaContext {
  method: string;
  path: string;
  url: string;
  request: KoaRequest;
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  state: Record<string, unknown>;
  set(field: string, value: string | string[]): void;
  redirect(url: string): void;
}
type KoaMiddleware = (ctx: KoaContext, next: () => Promise<void>) => Promise<void>;

export interface KoaIntegrationOptions extends HandlerOptions {}

export function radonKoa(auth: Radon, options: KoaIntegrationOptions = {}): KoaMiddleware {
  const cookieName = options.cookieName ?? "radon_session";
  return async (ctx) => {
    const normalized = toNormalized(ctx, cookieName);
    const result = await handleAuthRequest(auth, normalized, options);

    if (result.cookies) ctx.set("Set-Cookie", result.cookies.map(serializeCookie));
    if (result.headers) {
      for (const [k, v] of Object.entries(result.headers)) ctx.set(k, v);
    }
    if (result.status === 302 && result.headers?.Location) {
      ctx.redirect(result.headers.Location);
      return;
    }
    ctx.status = result.status;
    ctx.body = result.body;
  };
}

/** Middleware requiring a valid session; sets `ctx.state.user`. */
export function requireAuth(auth: Radon, options: { cookieName?: string } = {}): KoaMiddleware {
  const cookieName = options.cookieName ?? "radon_session";
  return async (ctx, next) => {
    const headers = flatten(ctx.request.headers);
    const token = extractToken({ headers, cookies: parseCookies(headers["cookie"]) }, cookieName);
    if (!token) {
      ctx.status = 401;
      ctx.body = { error: "unauthenticated" };
      return;
    }
    try {
      ctx.state.user = await auth.getSessionUser(token);
      ctx.state.userId = (ctx.state.user as { id: string }).id;
      await next();
    } catch {
      ctx.status = 401;
      ctx.body = { error: "unauthenticated" };
    }
  };
}

function toNormalized(ctx: KoaContext, cookieName: string): NormalizedRequest {
  const headers = flatten(ctx.request.headers);
  void cookieName;
  return {
    method: ctx.method,
    path: pathFromUrl(ctx.path || ctx.url),
    query: stringifyQuery(ctx.request.query),
    body: (ctx.request.body as Record<string, unknown>) ?? {},
    headers,
    cookies: parseCookies(headers["cookie"]),
  };
}

function flatten(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}
function stringifyQuery(q: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) {
    if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
  }
  return out;
}
function pathFromUrl(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}
