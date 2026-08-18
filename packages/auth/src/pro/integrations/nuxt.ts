import type { Radon } from "../../sdk/radon.js";
import {
  type WebHandlerOptions,
  createWebHandler,
  userFromWebRequest,
} from "./web-core.js";

/**
 * Nuxt 3 / Nitro (h3) integration.
 *
 * `radonNuxt(auth)` returns an h3 event handler you place at a catch-all route:
 * `server/routes/api/auth/[...radon].ts`.
 *
 * @example
 * // server/routes/api/auth/[...].ts
 * import { radonNuxt } from "@radonsdk/auth/pro/integrations/nuxt";
 * import { auth } from "~/server/utils/auth";
 * export default radonNuxt(auth, { basePath: "/api/auth" });
 */

// Minimal structural h3 event: we only need the underlying Web Request.
interface H3Event {
  web?: { request?: Request };
  node?: { req?: { url?: string; method?: string; headers: Record<string, string | string[] | undefined> } };
  request?: Request;
}

export function radonNuxt(auth: Radon, options: WebHandlerOptions = {}) {
  const handle = createWebHandler(auth, options);
  return async (event: H3Event): Promise<Response> => {
    const request = toWebRequest(event);
    return handle(request);
  };
}

/** Load the current user from an h3 event. Returns null if unauthenticated. */
export function getUser(
  auth: Radon,
  event: H3Event,
  cookieName?: string,
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  return userFromWebRequest(auth, toWebRequest(event), cookieName);
}

/** Best-effort extraction of a Web Request from an h3 event across Nitro versions. */
function toWebRequest(event: H3Event): Request {
  if (event.web?.request) return event.web.request;
  if (event.request) return event.request;
  // Fallback: build a minimal Request from the node req (GET/no-body paths).
  const req = event.node?.req;
  const url = req?.url ?? "/";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req?.headers ?? {})) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const host = headers.get("host") ?? "localhost";
  return new Request(`http://${host}${url}`, {
    method: req?.method ?? "GET",
    headers,
  });
}
