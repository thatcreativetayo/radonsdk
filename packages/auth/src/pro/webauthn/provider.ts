import type { RadonEngine } from "../../engine/radon.js";
import { WebAuthnError } from "../../errors.js";
import type { Metadata, RadonUser } from "../../types/entities.js";

/**
 * Passkeys / WebAuthn provider.
 *
 * ── What Radon does (server-side) ──────────────────────────────────────────
 *   • Generates registration & authentication *options* (challenges).
 *   • Verifies the browser's responses using `@simplewebauthn/server` (the
 *     audited reference implementation — we do NOT hand-roll CBOR/COSE/
 *     attestation parsing).
 *   • Stores registered credentials (public key + counter) on the user.
 *
 * ── What the CONSUMING APP must do (client-side) ───────────────────────────
 *   WebAuthn requires browser APIs Radon cannot call from the server. The app
 *   must, in the browser:
 *     1. Registration: send the options from `startRegistration()` to
 *        `navigator.credentials.create()` (or `@simplewebauthn/browser`'s
 *        `startRegistration`), then POST the result back to
 *        `finishRegistration()`.
 *     2. Authentication: send the options from `startAuthentication()` to
 *        `navigator.credentials.get()` (or the browser lib's
 *        `startAuthentication`), then POST the result back to
 *        `finishAuthentication()`.
 *   The challenge returned by the `start*` calls must be persisted between the
 *   two round-trips (session, cookie, or short-lived store) and passed back to
 *   the `finish*` calls — Radon returns it to you rather than assuming a store.
 *
 * Credentials are stored in the user's metadata under `__radon.passkeys`.
 */

const NS = "__radon";

/** A stored passkey credential. */
export interface StoredCredential {
  /** Base64URL credential id. */
  id: string;
  /** Base64URL public key (COSE). */
  publicKey: string;
  /** Signature counter (replay protection). */
  counter: number;
  /** Authenticator transports, if known. */
  transports?: string[];
  createdAt: string;
}

export interface WebAuthnProviderOptions {
  engine: RadonEngine;
  /** Relying Party name shown in the passkey prompt (your app name). */
  rpName: string;
  /** Relying Party ID — your registrable domain, e.g. "example.com" (no scheme/port). */
  rpID: string;
  /** Full origin(s) the app is served from, e.g. "https://example.com". */
  origin: string | string[];
  /** Injectable @simplewebauthn/server module, for testing. */
  lib?: SimpleWebAuthnServer;
}

/** The subset of @simplewebauthn/server we use (structural, for lazy import + testing). */
export interface SimpleWebAuthnServer {
  generateRegistrationOptions(opts: unknown): Promise<Record<string, unknown>>;
  verifyRegistrationResponse(opts: unknown): Promise<{
    verified: boolean;
    registrationInfo?: {
      credential?: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] };
      // older shape:
      credentialID?: Uint8Array | string;
      credentialPublicKey?: Uint8Array;
      counter?: number;
    };
  }>;
  generateAuthenticationOptions(opts: unknown): Promise<Record<string, unknown>>;
  verifyAuthenticationResponse(opts: unknown): Promise<{
    verified: boolean;
    authenticationInfo?: { newCounter: number; credentialID?: Uint8Array | string };
  }>;
}

export interface RegistrationChallenge {
  /** Pass these options to the browser's startRegistration/create call. */
  options: Record<string, unknown>;
  /** Persist this challenge and pass it back to finishRegistration. */
  challenge: string;
}

export interface AuthenticationChallenge {
  options: Record<string, unknown>;
  challenge: string;
}

export class WebAuthnProvider {
  private lib: SimpleWebAuthnServer | undefined;

  constructor(private readonly opts: WebAuthnProviderOptions) {
    this.lib = opts.lib;
  }

  private get origins(): string[] {
    return Array.isArray(this.opts.origin) ? this.opts.origin : [this.opts.origin];
  }

  /** Lazily load @simplewebauthn/server (optional peer dependency). */
  private async server(): Promise<SimpleWebAuthnServer> {
    if (this.lib) return this.lib;
    try {
      // @ts-ignore optional peer dependency, resolved at runtime only
      const mod = (await import("@simplewebauthn/server")) as unknown as SimpleWebAuthnServer;
      this.lib = mod;
      return mod;
    } catch {
      throw new WebAuthnError(
        'The "@simplewebauthn/server" package is required for passkeys. Run `npm install @simplewebauthn/server`.',
      );
    }
  }

  // ─── Registration ──────────────────────────────────────────────────────
  /** Step 1 of registration — produce options for the browser. */
  async startRegistration(userId: string): Promise<RegistrationChallenge> {
    const user = await this.getUser(userId);
    const lib = await this.server();
    const existing = this.readCredentials(user);

    const options = await lib.generateRegistrationOptions({
      rpName: this.opts.rpName,
      rpID: this.opts.rpID,
      userID: toBytes(user.id),
      userName: user.email ?? user.id,
      attestationType: "none",
      excludeCredentials: existing.map((c) => ({
        id: c.id,
        transports: c.transports,
      })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });

    return { options, challenge: String(options.challenge) };
  }

  /**
   * Step 2 of registration — verify the browser's response and store the
   * credential. `expectedChallenge` is the one returned by startRegistration.
   */
  async finishRegistration(input: {
    userId: string;
    response: unknown;
    expectedChallenge: string;
  }): Promise<{ credential: StoredCredential }> {
    const user = await this.getUser(input.userId);
    const lib = await this.server();

    const verification = await lib.verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      expectedOrigin: this.origins,
      expectedRPID: this.opts.rpID,
      requireUserVerification: false,
    });

    if (!verification.verified || !verification.registrationInfo) {
      throw new WebAuthnError("Passkey registration could not be verified.");
    }

    const info = verification.registrationInfo;
    // Support both the newer `credential` shape and the older flat shape.
    const cred = info.credential;
    const id = cred?.id ?? toB64Url(info.credentialID);
    const publicKey = cred?.publicKey ?? info.credentialPublicKey;
    const counter = cred?.counter ?? info.counter ?? 0;
    if (!id || !publicKey) {
      throw new WebAuthnError("Registration response missing credential material.");
    }

    const stored: StoredCredential = {
      id,
      publicKey: toB64UrlFromBytes(publicKey),
      counter,
      transports: cred?.transports,
      createdAt: new Date(this.opts.engine.config.now().getTime()).toISOString(),
    };

    const creds = this.readCredentials(user);
    creds.push(stored);
    await this.writeCredentials(user, creds);
    return { credential: stored };
  }

  // ─── Authentication ────────────────────────────────────────────────────
  /** Step 1 of authentication — produce options for the browser. */
  async startAuthentication(userId?: string): Promise<AuthenticationChallenge> {
    const lib = await this.server();
    let allowCredentials: Array<{ id: string; transports?: string[] }> | undefined;
    if (userId) {
      const user = await this.getUser(userId);
      allowCredentials = this.readCredentials(user).map((c) => ({
        id: c.id,
        transports: c.transports,
      }));
    }
    const options = await lib.generateAuthenticationOptions({
      rpID: this.opts.rpID,
      userVerification: "preferred",
      ...(allowCredentials ? { allowCredentials } : {}),
    });
    return { options, challenge: String(options.challenge) };
  }

  /**
   * Step 2 of authentication — verify the assertion and update the signature
   * counter. Returns the authenticated user. `userId` may be omitted for
   * usernameless/discoverable-credential (resident key) login, in which case
   * the credential id in the response is used to locate the user.
   */
  async finishAuthentication(input: {
    userId?: string;
    response: unknown;
    expectedChallenge: string;
  }): Promise<{ user: RadonUser }> {
    const lib = await this.server();

    const credentialId = extractCredentialId(input.response);
    const located = await this.findByCredentialId(input.userId, credentialId);
    if (!located) throw new WebAuthnError("Unknown passkey credential.");
    const { user, credential } = located;

    const verification = await lib.verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      expectedOrigin: this.origins,
      expectedRPID: this.opts.rpID,
      requireUserVerification: false,
      credential: {
        id: credential.id,
        publicKey: fromB64Url(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports,
      },
      // Older API name (kept for compatibility with @simplewebauthn v9).
      authenticator: {
        credentialID: credential.id,
        credentialPublicKey: fromB64Url(credential.publicKey),
        counter: credential.counter,
      },
    });

    if (!verification.verified || !verification.authenticationInfo) {
      throw new WebAuthnError("Passkey authentication could not be verified.");
    }

    // Update the counter to prevent replay.
    const creds = this.readCredentials(user).map((c) =>
      c.id === credential.id
        ? { ...c, counter: verification.authenticationInfo!.newCounter }
        : c,
    );
    await this.writeCredentials(user, creds);
    return { user };
  }

  /** List a user's registered passkeys (without exposing key material). */
  async listCredentials(userId: string): Promise<Array<Omit<StoredCredential, "publicKey">>> {
    const user = await this.getUser(userId);
    return this.readCredentials(user).map(({ publicKey, ...rest }) => {
      void publicKey;
      return rest;
    });
  }

  /** Remove a passkey by credential id. */
  async removeCredential(userId: string, credentialId: string): Promise<void> {
    const user = await this.getUser(userId);
    const creds = this.readCredentials(user).filter((c) => c.id !== credentialId);
    await this.writeCredentials(user, creds);
  }

  // ─── internals ─────────────────────────────────────────────────────────
  private async getUser(userId: string): Promise<RadonUser> {
    return this.opts.engine.getUser(userId);
  }

  private readCredentials(user: RadonUser): StoredCredential[] {
    const ns = (user.metadata[NS] as { passkeys?: StoredCredential[] } | undefined) ?? {};
    return ns.passkeys ? [...ns.passkeys] : [];
  }

  private async writeCredentials(user: RadonUser, creds: StoredCredential[]): Promise<void> {
    const prevNs = (user.metadata[NS] as Metadata | undefined) ?? {};
    const metadata: Metadata = { ...user.metadata, [NS]: { ...prevNs, passkeys: creds } };
    await this.opts.engine.adapter.updateUser(user.id, { metadata });
  }

  private async findByCredentialId(
    userId: string | undefined,
    credentialId: string | undefined,
  ): Promise<{ user: RadonUser; credential: StoredCredential } | null> {
    if (userId) {
      const user = await this.getUser(userId);
      const credential = this.readCredentials(user).find((c) => c.id === credentialId);
      return credential ? { user, credential } : null;
    }
    // Usernameless: look the credential up via a provider identity.
    if (!credentialId) return null;
    const found = await this.opts.engine.adapter.findUserByProvider("passkey", credentialId);
    if (!found) return null;
    const credential = this.readCredentials(found).find((c) => c.id === credentialId);
    return credential ? { user: found, credential } : null;
  }
}

// ─── encoding helpers ───────────────────────────────────────────────────────
function toBytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}
function toB64UrlFromBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}
function fromB64Url(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "base64url"));
}
function toB64Url(v: Uint8Array | string | undefined): string {
  if (v == null) return "";
  return typeof v === "string" ? v : Buffer.from(v).toString("base64url");
}

/** Pull the credential id out of a WebAuthn response object (browser sends `id`). */
function extractCredentialId(response: unknown): string | undefined {
  const r = response as { id?: string; rawId?: string } | null;
  return r?.id ?? r?.rawId ?? undefined;
}
