import type { Radon } from "../../sdk/radon.js";
import {
  type WebHandlerOptions,
  createWebHandler,
  userFromWebRequest,
} from "./web-core.js";

/**
 * Remix (and React Router v7) integration.
 *
 * `radonRemix(auth)` returns a handler you call from both the `loader` and
 * `action` of a splat route: `app/routes/api.auth.$.tsx`.
 *
 * @example
 * // app/routes/api.auth.$.tsx
 * import { radonRemix } from "@radonsdk/auth/pro/integrations/remix";
 * import { auth } from "~/auth.server";
 * const handle = radonRemix(auth, { basePath: "/api/auth" });
 * export const loader = ({ request }: { request: Request }) => handle(request);
 * export const action = ({ request }: { request: Request }) => handle(request);
 */
export function radonRemix(
  auth: Radon,
  options: WebHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return createWebHandler(auth, options);
}

/**
 * Load the current user inside a loader/action (e.g. to gate a route or return
 * user data). Returns null if unauthenticated.
 */
export function getUser(
  auth: Radon,
  request: Request,
  cookieName?: string,
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  return userFromWebRequest(auth, request, cookieName);
}
