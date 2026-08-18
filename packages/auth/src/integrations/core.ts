import type { Radon } from "../sdk/radon.js";
import { RadonError } from "../errors.js";

/**
 * Framework-agnostic HTTP core.
 *
 * The four framework integrations (Next, Express, Fastify, Hono) are thin
 * adapters that normalize their native request into {@link NormalizedRequest},
 * call {@link handleAuthRequest}, and write {@link NormalizedResponse} back.
 * All actual auth logic lives here, once.
 */

export interface NormalizedRequest {
  method: string;
  /** Path *after* the mount point, e.g. "/email-code/send". */
  path: string;
  query: Record<string, string>;
  /** Parsed JSON body (or {} for GET). */
  body: Record<string, unknown>;
  /** Lowercased header map. */
  headers: Record<string, string>;
  cookies: Record<string, string>;
}

export interface CookieDirective {
  name: string;
  value: string;
  options: CookieOptions;
}

export interface CookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "strict" | "lax" | "none";
  path?: string;
  maxAge?: number;
  expires?: Date;
  domain?: string;
}

export interface NormalizedResponse {
  status: number;
  body: unknown;
  /** Extra headers (e.g. Location for redirects). */
  headers?: Record<string, string>;
  /** Cookies to set. */
  cookies?: CookieDirective[];
}

export interface HandlerOptions {
  /** Name of the session cookie. Default "radon_session". */
  cookieName?: string;
  /** Options applied to the session cookie. */
  cookieOptions?: CookieOptions;
  /** Where to send the user after a successful magic-link/OAuth callback. Default "/". */
  successRedirect?: string;
  /** Where to send the user after a failed callback. Default "/". */
  failureRedirect?: string;
}

const DEFAULT_COOKIE = "radon_session";

/**
 * Secure-by-default session cookie options: HttpOnly (no JS access, blocks XSS
 * token theft), Secure (HTTPS only), SameSite=Lax (blocks cross-site POST/CSRF
 * while allowing top-level navigation). All overridable, but safe out of the box.
 */
export function sessionCookieOptions(
  maxAgeSec: number,
  overrides?: CookieOptions,
): CookieOptions {
  const merged: CookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSec,
    ...overrides,
  };
  // Browsers reject SameSite=None cookies without Secure; enforce it.
  if (merged.sameSite === "none") merged.secure = true;
  return merged;
}

interface Ctx {
  auth: Radon;
  opts: Required<Pick<HandlerOptions, "cookieName" | "successRedirect" | "failureRedirect">> & {
    cookieOptions?: CookieOptions;
  };
}

/**
 * Route the normalized request to the right auth action.
 *
 * Recognized routes (relative to the mount point):
 *   POST /email-code/send      { email }
 *   POST /email-code/verify    { email, code }        → sets session cookie
 *   POST /magic-link/send      { email }
 *   GET  /magic-link/verify?token=…                   → sets cookie, redirects
 *   POST /password/signup      { email, password }    → sets session cookie
 *   POST /password/login       { email, password }    → sets session cookie
 *   POST /password/request-reset { email }
 *   POST /password/reset       { token, newPassword }
 *   GET  /google/start[?redirect=…]                   → redirects to Google
 *   GET  /google/callback?code=…&state=…              → sets cookie, redirects
 *   POST /logout                                      → clears session cookie
 *   GET  /session                                     → { user } | 401
 */
export async function handleAuthRequest(
  auth: Radon,
  req: NormalizedRequest,
  options: HandlerOptions = {},
): Promise<NormalizedResponse> {
  const ctx: Ctx = {
    auth,
    opts: {
      cookieName: options.cookieName ?? DEFAULT_COOKIE,
      successRedirect: options.successRedirect ?? "/",
      failureRedirect: options.failureRedirect ?? "/",
      cookieOptions: options.cookieOptions,
    },
  };
  const path = normalizePath(req.path);
  const key = `${req.method.toUpperCase()} ${path}`;

  try {
    switch (key) {
      case "POST /email-code/send":
        return await emailCodeSend(ctx, req);
      case "POST /email-code/verify":
        return await emailCodeVerify(ctx, req);
      case "POST /magic-link/send":
        return await magicLinkSend(ctx, req);
      case "GET /magic-link/verify":
        return await magicLinkVerify(ctx, req);
      case "POST /password/signup":
        return await passwordSignup(ctx, req);
      case "POST /password/login":
        return await passwordLogin(ctx, req);
      case "POST /password/request-reset":
        return await passwordRequestReset(ctx, req);
      case "POST /password/reset":
        return await passwordReset(ctx, req);
      case "GET /google/start":
        return googleStart(ctx, req);
      case "GET /google/callback":
        return await googleCallback(ctx, req);
      case "POST /logout":
        return logout(ctx);
      case "GET /session":
        return await session(ctx, req);
      default:
        return { status: 404, body: { error: "not_found", route: key } };
    }
  } catch (err) {
    return errorResponse(err);
  }
}

// ─── Route handlers ─────────────────────────────────────────────────────────

async function emailCodeSend(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  const { expiresAt } = await ctx.auth.emailCode.sendCode({ email });
  return json({ ok: true, expiresAt });
}

async function emailCodeVerify(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  const code = requireString(req.body.code, "code");
  const { user } = await ctx.auth.emailCode.verify({ email, code });
  return sessionJson(ctx, user.id, { user });
}

async function magicLinkSend(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  await ctx.auth.magicLink.sendLink({ email });
  return json({ ok: true });
}

async function magicLinkVerify(ctx: Ctx, req: NormalizedRequest) {
  const token = requireString(req.query.token, "token");
  try {
    const { user } = await ctx.auth.magicLink.verify(token);
    return sessionRedirect(ctx, user.id, ctx.opts.successRedirect);
  } catch {
    return redirect(ctx.opts.failureRedirect);
  }
}

async function passwordSignup(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  const password = requireString(req.body.password, "password");
  const { user } = await ctx.auth.emailPassword.signup({ email, password });
  return sessionJson(ctx, user.id, { user });
}

async function passwordLogin(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  const password = requireString(req.body.password, "password");
  const { user } = await ctx.auth.emailPassword.login({ email, password });
  return sessionJson(ctx, user.id, { user });
}

async function passwordRequestReset(ctx: Ctx, req: NormalizedRequest) {
  const email = requireString(req.body.email, "email");
  await ctx.auth.emailPassword.requestReset({ email });
  // Always 200 to avoid user enumeration.
  return json({ ok: true });
}

async function passwordReset(ctx: Ctx, req: NormalizedRequest) {
  const token = requireString(req.body.token, "token");
  const newPassword = requireString(req.body.newPassword, "newPassword");
  const { user } = await ctx.auth.emailPassword.setPassword({ token, newPassword });
  return json({ ok: true, user });
}

function googleStart(ctx: Ctx, req: NormalizedRequest) {
  const url = ctx.auth.google.getAuthUrl({ state: req.query.state });
  return redirect(url);
}

async function googleCallback(ctx: Ctx, req: NormalizedRequest) {
  const code = req.query.code;
  if (!code) return redirect(ctx.opts.failureRedirect);
  try {
    const { user } = await ctx.auth.google.handleCallback(code);
    return sessionRedirect(ctx, user.id, ctx.opts.successRedirect);
  } catch {
    return redirect(ctx.opts.failureRedirect);
  }
}

function logout(ctx: Ctx): NormalizedResponse {
  return {
    status: 200,
    body: { ok: true },
    cookies: [
      {
        name: ctx.opts.cookieName,
        value: "",
        options: { ...sessionCookieOptions(0, ctx.opts.cookieOptions), maxAge: 0 },
      },
    ],
  };
}

async function session(ctx: Ctx, req: NormalizedRequest): Promise<NormalizedResponse> {
  const token = extractToken(req, ctx.opts.cookieName);
  if (!token) return { status: 401, body: { error: "unauthenticated" } };
  try {
    const user = await ctx.auth.getSessionUser(token);
    return json({ user });
  } catch {
    return { status: 401, body: { error: "unauthenticated" } };
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Read the session token from the Authorization header or the session cookie. */
export function extractToken(
  req: Pick<NormalizedRequest, "headers" | "cookies">,
  cookieName: string,
): string | null {
  const auth = req.headers["authorization"];
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return req.cookies[cookieName] ?? null;
}

function sessionCookieFor(ctx: Ctx, userId: string): CookieDirective {
  const { token, expiresAt } = ctx.auth.createSessionToken(userId);
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  return {
    name: ctx.opts.cookieName,
    value: token,
    options: sessionCookieOptions(maxAge, ctx.opts.cookieOptions),
  };
}

function sessionJson(ctx: Ctx, userId: string, body: unknown): NormalizedResponse {
  return { status: 200, body, cookies: [sessionCookieFor(ctx, userId)] };
}

function sessionRedirect(ctx: Ctx, userId: string, location: string): NormalizedResponse {
  return {
    status: 302,
    body: null,
    headers: { Location: location },
    cookies: [sessionCookieFor(ctx, userId)],
  };
}

function json(body: unknown, status = 200): NormalizedResponse {
  return { status, body };
}

function redirect(location: string): NormalizedResponse {
  return { status: 302, body: null, headers: { Location: location } };
}

function errorResponse(err: unknown): NormalizedResponse {
  if (err instanceof RadonError) {
    const status = statusForError(err.code);
    const body: Record<string, unknown> = { error: err.code, message: err.message };
    if (err.code === "rate_limit_exceeded" && "retryAfterMs" in err) {
      body.retryAfterMs = (err as { retryAfterMs: number }).retryAfterMs;
    }
    return { status, body };
  }
  return { status: 500, body: { error: "internal_error" } };
}

function statusForError(code: string): number {
  switch (code) {
    case "rate_limit_exceeded":
      return 429;
    case "invalid_credentials":
    case "token_invalid":
    case "code_invalid":
    case "code_expired":
    case "code_not_found":
    case "max_attempts_exceeded":
    case "api_key_invalid":
    case "refresh_token_invalid":
      return 401;
    case "not_authorized":
      return 403;
    case "email_exists":
      return 409;
    case "weak_password":
    case "invalid_config":
    case "org_error":
    case "encryption_required":
      return 400;
    case "license_required":
    case "adapter_capability":
      return 501;
    case "provider_not_configured":
      return 501;
    case "user_not_found":
      return 404;
    default:
      return 400;
  }
}

function normalizePath(path: string): string {
  let p = path || "/";
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RadonError("invalid_config", `Missing or invalid "${field}".`);
  }
  return value;
}

/** Serialize a cookie directive to a Set-Cookie header value. */
export function serializeCookie(dir: CookieDirective): string {
  const o = dir.options;
  const parts = [`${dir.name}=${encodeURIComponent(dir.value)}`];
  if (o.maxAge !== undefined) parts.push(`Max-Age=${o.maxAge}`);
  if (o.expires) parts.push(`Expires=${o.expires.toUTCString()}`);
  if (o.domain) parts.push(`Domain=${o.domain}`);
  parts.push(`Path=${o.path ?? "/"}`);
  if (o.httpOnly) parts.push("HttpOnly");
  if (o.secure) parts.push("Secure");
  if (o.sameSite) parts.push(`SameSite=${capitalize(o.sameSite)}`);
  return parts.join("; ");
}

/** Parse a Cookie header into a map. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
