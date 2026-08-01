import type { Radon } from "../../sdk/radon.js";
import type { HandlerOptions } from "../../integrations/core.js";
import { handleAuthRequest } from "../../integrations/core.js";
import {
  requestToNormalized,
  toResponse,
  tokenFromRequest,
} from "../../integrations/hono.js";

/**
 * Shared Web-standard (Fetch API) request handler used by the SvelteKit, Nuxt,
 * Remix, and Astro integrations. Each of those frameworks exposes a Web
 * `Request` and expects a Web `Response`, so they all reduce to this.
 */

export interface WebHandlerOptions extends HandlerOptions {
  /** Mount path of the auth route, e.g. "/api/auth". Stripped before routing. */
  basePath?: string;
}

/** Build a `(request: Request) => Promise<Response>` auth handler. */
export function createWebHandler(
  auth: Radon,
  options: WebHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const basePath = options.basePath ?? "/api/auth";
  return async (request: Request): Promise<Response> => {
    const normalized = await requestToNormalized(request, basePath, options.cookieName);
    const result = await handleAuthRequest(auth, normalized, options);
    return toResponse(result);
  };
}

/** Load the current user from a Web `Request`, or null. */
export async function userFromWebRequest(
  auth: Radon,
  request: Request,
  cookieName = "radon_session",
): Promise<Awaited<ReturnType<Radon["getSessionUser"]>> | null> {
  const token = tokenFromRequest(request, cookieName);
  if (!token) return null;
  try {
    return await auth.getSessionUser(token);
  } catch {
    return null;
  }
}

export { requestToNormalized, toResponse, tokenFromRequest };
