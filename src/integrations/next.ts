import type { Radon } from "../sdk/radon.js";
import type { HandlerOptions } from "./core.js";
import { handleAuthRequest } from "./core.js";
import { requestToNormalized, toResponse, tokenFromRequest } from "./hono.js";

/**
 * Next.js App Router integration.
 *
 * `radonNextHandler(auth)` returns a handler you export for every method from a
 * catch-all route: `app/api/auth/[...radon]/route.ts`.
 *
 * @example
 * // app/api/auth/[...radon]/route.ts
 * import { radonNextHandler } from "@radonsdk/auth/integrations/next";
 * import { auth } from "@/lib/auth";
 * const handler = radonNextHandler(auth, { basePath: "/api/auth" });
 * export const GET = handler;
 * export const POST = handler;
 */

export interface NextIntegrationOptions extends HandlerOptions {
  /** Mount path of the catch-all route, e.g. "/api/auth". */
  basePath?: string;
}

type NextRouteHandler = (request: Request) => Promise<Response>;

/** A single handler to export as GET/POST from a catch-all App Router route. */
export function radonNextHandler(
  auth: Radon,
  options: NextIntegrationOptions = {},
): NextRouteHandler {
  const basePath = options.basePath ?? "/api/auth";
  return async (request: Request): Promise<Response> => {
    const normalized = await requestToNormalized(request, basePath, options.cookieName);
    const result = await handleAuthRequest(auth, normalized, options);
    return toResponse(result);
  };
}

/**
 * Read the current user from a Web `Request` (e.g. in a Route Handler, Server
 * Action, or middleware). Returns the user or `null`.
 */
export async function getUserFromRequest(
  auth: Radon,
  request: Request,
  options: { cookieName?: string } = {},
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  const token = tokenFromRequest(request, options.cookieName ?? "radon_session");
  if (!token) return null;
  try {
    return await auth.getSessionUser(token);
  } catch {
    return null;
  }
}

/**
 * Next.js middleware helper: returns the verified JWT claims (no DB hit) or
 * `null`. Use in `middleware.ts` to gate routes cheaply.
 */
export function getSessionClaims(
  auth: Radon,
  request: Request,
  options: { cookieName?: string } = {},
): ReturnType<Radon["verifyToken"]> | null {
  const token = tokenFromRequest(request, options.cookieName ?? "radon_session");
  if (!token) return null;
  try {
    return auth.verifyToken(token);
  } catch {
    return null;
  }
}

// CSRF helpers (double-submit cookie) for your own state-changing endpoints.
export { issueCsrfToken, verifyCsrfToken, CSRF_COOKIE, CSRF_HEADER } from "./csrf.js";
