import { randomBytes } from "node:crypto";
import { timingSafeEqualStr } from "../engine/encryption.js";
import type { CookieOptions } from "./core.js";

/**
 * CSRF protection helpers (double-submit cookie pattern).
 *
 * Radon's built-in auth routes are safe against CSRF by design: the sensitive
 * ones are POSTs that require a JSON body (so they can't be triggered by a
 * simple cross-site form) and the session cookie defaults to `SameSite=Lax`,
 * which already blocks cross-site POST cookie attachment. The GET callbacks
 * (magic-link/OAuth) are protected by unguessable one-time tokens and the OAuth
 * `state` parameter.
 *
 * For a consuming app's OWN state-changing endpoints that rely on the session
 * cookie, use these helpers to add double-submit CSRF tokens:
 *
 *   1. `issueCsrfToken()` → set the returned cookie AND expose the token to your
 *      frontend (e.g. in the page or a readable cookie).
 *   2. On each state-changing request, the frontend echoes the token in a header
 *      (e.g. `X-CSRF-Token`); call `verifyCsrfToken(cookieValue, headerValue)`.
 *
 * The token is compared in constant time.
 */

export const CSRF_COOKIE = "radon_csrf";
export const CSRF_HEADER = "x-csrf-token";

export interface CsrfToken {
  /** The token value to expose to the frontend (readable). */
  token: string;
  /** Cookie directive fields for the CSRF cookie. */
  cookie: { name: string; value: string; options: CookieOptions };
}

/**
 * Mint a CSRF token + its cookie. The CSRF cookie is deliberately NOT httpOnly
 * (the frontend must read it to echo it back) but is Secure + SameSite=Lax.
 */
export function issueCsrfToken(options: { cookieName?: string; secure?: boolean } = {}): CsrfToken {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    cookie: {
      name: options.cookieName ?? CSRF_COOKIE,
      value: token,
      options: {
        httpOnly: false,
        secure: options.secure ?? true,
        sameSite: "lax",
        path: "/",
      },
    },
  };
}

/**
 * Verify a double-submit CSRF token: the value from the cookie must match the
 * value echoed in the request header/body. Constant-time comparison; returns
 * false if either is missing.
 */
export function verifyCsrfToken(
  cookieValue: string | undefined | null,
  submittedValue: string | undefined | null,
): boolean {
  if (!cookieValue || !submittedValue) return false;
  return timingSafeEqualStr(cookieValue, submittedValue);
}
