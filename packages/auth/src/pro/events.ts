import type {
  RadonApiKey,
  RadonOrg,
  RadonOrgMembership,
  RadonSession,
  RadonUser,
} from "../types/entities.js";

/**
 * Event system — consuming apps hook side effects (analytics, provisioning,
 * audit logs) without forking Radon.
 *
 * Handlers are async and isolated: a throwing/rejecting handler is caught and
 * reported via `onError` (if provided) but never breaks the auth flow that
 * emitted the event.
 *
 * Subscribing is a Pro feature (exposed via `auth.on(...)`), but emission is
 * unconditional — the SDK/engine always emit, and with no subscribers it's a
 * no-op. That keeps the hot path identical across tiers.
 */

/** The typed event map: event name → payload shape. */
export interface RadonEventMap {
  "user.created": { user: RadonUser };
  "user.updated": { user: RadonUser };
  "user.deleted": { userId: string };
  "session.created": { session: RadonSession; user: RadonUser };
  "session.revoked": { userId: string; sessionId?: string; all?: boolean };
  login: { user: RadonUser; method: string };
  "refresh.rotated": { userId: string; familyId: string };
  "refresh.reuse_detected": { userId: string; familyId: string };
  "apikey.created": { apiKey: RadonApiKey };
  "apikey.revoked": { apiKeyId: string };
  "org.created": { org: RadonOrg };
  "org.member_added": { membership: RadonOrgMembership };
  "org.member_removed": { orgId: string; userId: string };
  "org.invite_sent": { orgId: string; email: string };
  impersonation: { adminUserId: string; targetUserId: string };
}

export type RadonEventName = keyof RadonEventMap;
export type RadonEventHandler<E extends RadonEventName> = (
  payload: RadonEventMap[E],
) => void | Promise<void>;

export interface EventBusOptions {
  /** Called when a handler throws/rejects. Defaults to console.error. */
  onError?: (error: unknown, event: RadonEventName) => void;
}

/** Unsubscribe function returned by `on`. */
export type Unsubscribe = () => void;

export class EventBus {
  private readonly handlers = new Map<RadonEventName, Set<(p: unknown) => unknown>>();
  private readonly onError: (error: unknown, event: RadonEventName) => void;

  constructor(options: EventBusOptions = {}) {
    this.onError =
      options.onError ??
      ((err, event) => {
        // eslint-disable-next-line no-console
        console.error(`[radon] event handler for "${event}" failed:`, err);
      });
  }

  /** Subscribe to an event. Returns an unsubscribe function. */
  on<E extends RadonEventName>(event: E, handler: RadonEventHandler<E>): Unsubscribe {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    const fn = handler as (p: unknown) => unknown;
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  /** Subscribe to an event for a single firing. */
  once<E extends RadonEventName>(event: E, handler: RadonEventHandler<E>): Unsubscribe {
    const off = this.on(event, async (payload) => {
      off();
      await handler(payload);
    });
    return off;
  }

  /**
   * Emit an event. Fire-and-forget: awaits all handlers but swallows individual
   * failures through `onError`. Never throws.
   */
  async emit<E extends RadonEventName>(event: E, payload: RadonEventMap[E]): Promise<void> {
    const set = this.handlers.get(event);
    if (!set || set.size === 0) return;
    await Promise.all(
      [...set].map(async (handler) => {
        try {
          await handler(payload);
        } catch (err) {
          this.onError(err, event);
        }
      }),
    );
  }

  /** Number of handlers registered for an event (mostly for tests). */
  listenerCount(event: RadonEventName): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
