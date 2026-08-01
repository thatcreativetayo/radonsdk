import bcrypt from "bcryptjs";

/**
 * Pluggable password hashing.
 *
 * Defaults to bcrypt (via `bcryptjs`, a pure-JS implementation that needs no
 * native build). Swap in argon2 or scrypt by implementing this interface and
 * passing it to the email/password provider.
 */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

export interface BcryptHasherOptions {
  /** bcrypt cost factor. Default 10. */
  rounds?: number;
}

/** The default bcrypt hasher. */
export function bcryptHasher(options: BcryptHasherOptions = {}): PasswordHasher {
  const rounds = options.rounds ?? 10;
  return {
    async hash(password: string): Promise<string> {
      return bcrypt.hash(password, rounds);
    },
    async verify(password: string, hash: string): Promise<boolean> {
      try {
        return await bcrypt.compare(password, hash);
      } catch {
        return false;
      }
    },
  };
}
