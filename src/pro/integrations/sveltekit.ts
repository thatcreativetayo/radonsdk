import type { Radon } from "../../sdk/radon.js";
import {
  type WebHandlerOptions,
  createWebHandler,
  userFromWebRequest,
} from "./web-core.js";

/**
 * SvelteKit integration.
 *
 * `radonSvelteKit(auth)` returns a request handler you re-export for every
 * method from a catch-all route: `src/routes/api/auth/[...radon]/+server.ts`.
 *
 * @example
 * // src/routes/api/auth/[...radon]/+server.ts
 * import { radonSvelteKit } from "@radonsdk/auth/pro/integrations/sveltekit";
 * import { auth } from "$lib/auth";
 * const handle = radonSvelteKit(auth, { basePath: "/api/auth" });
 * export const GET = ({ request }) => handle(request);
 * export const POST = ({ request }) => handle(request);
 */
export function radonSvelteKit(
  auth: Radon,
  options: WebHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return createWebHandler(auth, options);
}

/**
 * Load the current user in a `load` function or endpoint. Returns null if
 * unauthenticated. Use in `hooks.server.ts` to populate `event.locals.user`.
 */
export function getUser(
  auth: Radon,
  request: Request,
  cookieName?: string,
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  return userFromWebRequest(auth, request, cookieName);
}
