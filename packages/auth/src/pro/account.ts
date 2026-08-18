import type { RadonEngine } from "../engine/radon.js";
import { UserNotFoundError } from "../errors.js";
import { sanitize } from "../providers/email-password.js";
import type { UserDataExport } from "../types/adapter.js";
import { adapterSupports, requireAdapterMethod } from "./capability.js";
import type { EventBus } from "./events.js";

/**
 * Account lifecycle (Pro): GDPR data export and right-to-be-forgotten deletion.
 *
 * Export gathers every stored record for a user. Deletion cascades to all
 * child records (sessions, codes, identities, refresh tokens, API keys, org
 * memberships) before removing the user row.
 */

export interface AccountProviderOptions {
  engine: RadonEngine;
  events?: EventBus;
}

export class AccountProvider {
  constructor(private readonly opts: AccountProviderOptions) {}

  /**
   * Right-to-access: return everything Radon has stored for a user. The user
   * object is sanitized of Radon-internal secret material (password hash, TOTP
   * secret, passkey private material) before being returned.
   */
  async exportData(userId: string): Promise<UserDataExport> {
    if (!userId || typeof userId !== "string") throw new UserNotFoundError();
    const exportFn = requireAdapterMethod(
      this.opts.engine.adapter,
      "exportUserData",
      "data export",
    );
    const data = await exportFn(userId);
    if (!data.user) throw new UserNotFoundError();
    return { ...data, user: sanitize(data.user) };
  }

  /**
   * Right-to-be-forgotten: fully delete a user and all associated records.
   * Prefers the adapter's atomic `deleteUser` cascade; falls back to a manual
   * cascade using the individual revoke/delete methods when the adapter doesn't
   * implement `deleteUser`.
   */
  async deleteUser(userId: string): Promise<void> {
    if (!userId || typeof userId !== "string") throw new UserNotFoundError();
    const adapter = this.opts.engine.adapter;

    // Confirm existence for a clear error and a correct event payload.
    const user = await adapter.findUserById(userId);
    if (!user) throw new UserNotFoundError();

    if (adapterSupports(adapter, "deleteUser")) {
      await adapter.deleteUser!(userId);
    } else {
      // Manual best-effort cascade for adapters without a native deleteUser.
      await adapter.deleteUserSessions(userId);
      if (adapterSupports(adapter, "revokeUserRefreshTokens")) {
        await adapter.revokeUserRefreshTokens!(userId);
      }
      // No generic "delete user row" without deleteUser — surface the gap.
      requireAdapterMethod(adapter, "deleteUser", "account deletion");
    }

    await this.opts.events?.emit("user.deleted", { userId });
  }
}
