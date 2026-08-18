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
 * NestJS integration.
 *
 * NestJS sits on Express (or Fastify) under the hood, so Radon plugs in as:
 *   • `radonNestHandler(auth)` — a `(req, res) => void` you call from a
 *     catch-all controller route to serve all auth endpoints.
 *   • `createRadonAuthGuard(auth)` — a `CanActivate` guard class that requires a
 *     valid session and attaches the user to `request.radonUser`.
 *
 * @example
 * // auth.controller.ts (Express platform)
 * import { All, Controller, Req, Res } from "@nestjs/common";
 * import { radonNestHandler } from "@radonsdk/auth/pro/integrations/nestjs";
 * import { auth } from "./auth";
 *
 * const handler = radonNestHandler(auth, { basePath: "/api/auth" });
 *
 * @Controller("api/auth")
 * export class AuthController {
 *   @All("*")
 *   handle(@Req() req: any, @Res() res: any) { return handler(req, res); }
 * }
 *
 * @example
 * // Guarding a route:
 * const RadonAuthGuard = createRadonAuthGuard(auth);
 * @UseGuards(RadonAuthGuard)
 */

interface NodeReq {
  method: string;
  url: string;
  originalUrl?: string;
  baseUrl?: string;
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}
interface NodeRes {
  statusCode: number;
  setHeader(name: string, value: string | string[]): void;
  end(body?: string): void;
  writeHead?(status: number, headers?: Record<string, string | string[]>): void;
}

export interface NestIntegrationOptions extends HandlerOptions {
  /** Mount path, e.g. "/api/auth". Stripped from the incoming URL before routing. */
  basePath?: string;
}

/** A `(req, res) => Promise<void>` handler for a NestJS catch-all route. */
export function radonNestHandler(auth: Radon, options: NestIntegrationOptions = {}) {
  const cookieName = options.cookieName ?? "radon_session";
  const basePath = options.basePath ?? "";
  return async (req: NodeReq, res: NodeRes): Promise<void> => {
    const normalized = toNormalized(req, basePath, cookieName);
    const result = await handleAuthRequest(auth, normalized, options);

    const headers: Record<string, string | string[]> = {};
    if (result.headers) Object.assign(headers, result.headers);
    if (result.cookies) headers["Set-Cookie"] = result.cookies.map(serializeCookie);

    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (result.status === 302 && result.headers?.Location) {
      res.statusCode = 302;
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.statusCode = result.status;
    res.end(JSON.stringify(result.body ?? null));
  };
}

/** Minimal Nest execution-context shape. */
interface ExecutionContextLike {
  switchToHttp(): { getRequest(): NodeReq };
}
interface CanActivateLike {
  canActivate(context: ExecutionContextLike): Promise<boolean>;
}

/**
 * Create a NestJS `CanActivate` guard class enforcing a valid Radon session.
 * On success it attaches the user to `request.radonUser`.
 */
export function createRadonAuthGuard(
  auth: Radon,
  options: { cookieName?: string } = {},
): new () => CanActivateLike {
  const cookieName = options.cookieName ?? "radon_session";
  return class RadonAuthGuard implements CanActivateLike {
    async canActivate(context: ExecutionContextLike): Promise<boolean> {
      const req = context.switchToHttp().getRequest();
      const headers = flatten(req.headers);
      const token = extractToken(
        { headers, cookies: parseCookies(headers["cookie"]) },
        cookieName,
      );
      if (!token) return false;
      try {
        req.radonUser = await auth.getSessionUser(token);
        req.radonUserId = (req.radonUser as { id: string }).id;
        return true;
      } catch {
        return false;
      }
    }
  };
}

function toNormalized(req: NodeReq, basePath: string, cookieName: string): NormalizedRequest {
  const headers = flatten(req.headers);
  const rawUrl = req.originalUrl ?? req.url ?? "/";
  let path = pathFromUrl(rawUrl);
  if (basePath && path.startsWith(basePath)) path = path.slice(basePath.length) || "/";
  void cookieName;
  return {
    method: req.method,
    path,
    query: parseQuery(rawUrl, req.query),
    body: (req.body as Record<string, unknown>) ?? {},
    headers,
    cookies: parseCookies(headers["cookie"]),
  };
}

function parseQuery(
  url: string,
  parsed?: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (parsed) {
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
      else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
    }
    if (Object.keys(out).length) return out;
  }
  const q = url.indexOf("?");
  if (q !== -1) {
    new URLSearchParams(url.slice(q + 1)).forEach((v, k) => {
      if (!(k in out)) out[k] = v;
    });
  }
  return out;
}

function flatten(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}
function pathFromUrl(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}
