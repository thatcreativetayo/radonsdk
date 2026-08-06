import type { Radon } from "../../sdk/radon.js";
import {
  type WebHandlerOptions,
  createWebHandler,
  userFromWebRequest,
} from "./web-core.js";

/**
 * Astro integration.
 *
 * `radonAstro(auth)` returns a handler you re-export for every method from a
 * catch-all endpoint: `src/pages/api/auth/[...radon].ts`.
 *
 * @example
 * // src/pages/api/auth/[...radon].ts
 * import { radonAstro } from "@radonsdk/auth/pro/integrations/astro";
 * import { auth } from "../../../lib/auth";
 * const handle = radonAstro(auth, { basePath: "/api/auth" });
 * export const GET = ({ request }: { request: Request }) => handle(request);
 * export const POST = ({ request }: { request: Request }) => handle(request);
 */
export function radonAstro(
  auth: Radon,
  options: WebHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return createWebHandler(auth, options);
}

/**
 * Load the current user inside a page/endpoint (from `Astro.request` or the
 * endpoint's `request`). Returns null if unauthenticated. Populate
 * `Astro.locals.user` from middleware with this.
 */
export function getUser(
  auth: Radon,
  request: Request,
  cookieName?: string,
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  return userFromWebRequest(auth, request, cookieName);
}
