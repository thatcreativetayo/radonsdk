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
 * Fastify integration.
 *
 * `radonFastify(auth)` is a Fastify plugin registering all auth routes.
 * `requireAuth(auth)` is a preHandler hook guarding your own routes.
 *
 * @example
 * import Fastify from "fastify";
 * import { radonFastify, requireAuth } from "@radonsdk/auth/integrations/fastify";
 *
 * const app = Fastify();
 * await app.register(radonFastify(auth), { prefix: "/api/auth" });
 * app.get("/me", { preHandler: requireAuth(auth) }, (req) => req.radonUser);
 */

// Minimal structural types so we don't depend on fastify.
interface FastifyReq {
  method: string;
  url: string;
  query: unknown;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}
interface FastifyReply {
  code(status: number): FastifyReply;
  header(name: string, value: string | string[]): FastifyReply;
  redirect(url: string): unknown;
  send(body?: unknown): unknown;
}
interface FastifyInstance {
  all(path: string, handler: (req: FastifyReq, reply: FastifyReply) => unknown): unknown;
}
type Plugin = (
  instance: FastifyInstance,
  opts: unknown,
  done: (err?: Error) => void,
) => void;

export interface FastifyIntegrationOptions extends HandlerOptions {}

/** Fastify plugin that registers a catch-all auth route. Register with a `prefix`. */
export function radonFastify(
  auth: Radon,
  options: FastifyIntegrationOptions = {},
): Plugin {
  const cookieName = options.cookieName ?? "radon_session";
  const plugin: Plugin = (instance, _opts, done) => {
    instance.all("/*", async (req, reply) => {
      const normalized = toNormalized(req, cookieName);
      const result = await handleAuthRequest(auth, normalized, options);

      if (result.cookies) {
        reply.header("Set-Cookie", result.cookies.map(serializeCookie));
      }
      if (result.headers) {
        for (const [k, v] of Object.entries(result.headers)) reply.header(k, v);
      }
      if (result.status === 302 && result.headers?.Location) {
        return reply.redirect(result.headers.Location);
      }
      return reply.code(result.status).send(result.body);
    });
    done();
  };
  return plugin;
}

/** preHandler hook requiring a valid session; attaches `req.radonUser`. */
export function requireAuth(auth: Radon, options: { cookieName?: string } = {}) {
  const cookieName = options.cookieName ?? "radon_session";
  return async (req: FastifyReq, reply: FastifyReply) => {
    const headers = flattenHeaders(req.headers);
    const token = extractToken(
      { headers, cookies: parseCookies(headers["cookie"]) },
      cookieName,
    );
    if (!token) {
      reply.code(401).send({ error: "unauthenticated" });
      return;
    }
    try {
      req.radonUser = await auth.getSessionUser(token);
      req.radonUserId = (req.radonUser as { id: string }).id;
    } catch {
      reply.code(401).send({ error: "unauthenticated" });
    }
  };
}

function toNormalized(req: FastifyReq, cookieName: string): NormalizedRequest {
  const headers = flattenHeaders(req.headers);
  return {
    method: req.method,
    path: pathFromUrl(req.url),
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

function stringifyQuery(query: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
      else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
    }
  }
  return out;
}

function pathFromUrl(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

// CSRF helpers (double-submit cookie) for your own state-changing endpoints.
export { issueCsrfToken, verifyCsrfToken, CSRF_COOKIE, CSRF_HEADER } from "./csrf.js";
