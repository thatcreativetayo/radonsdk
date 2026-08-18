import type { HookErrorHandler } from "../core/config.js";
import type { EmailEvent, EmailMessage, SendResult } from "../core/types.js";

/**
 * Plugin / hook system — the customization layer.
 *
 * Hooks are composable **middleware**, not hardcoded callbacks. Two kinds:
 *
 *  - **Lifecycle hooks** (`onSent`, `onError`, `onEmailEvent`, `onBounced`,
 *    `onComplained`) fire after a send completes or when a matching normalized
 *    webhook arrives. Many can be registered; they run in registration order and
 *    their failures are isolated (reported via `onEventError`, never breaking a
 *    send).
 *
 *  - **Send middleware** wraps `send()` with an around-style
 *    `(message, next) => next(message)` signature, so a plugin can mutate the
 *    message (add tags/headers, enforce a suppression list), short-circuit, or
 *    post-process the result. Middleware composes like an onion — first
 *    registered is outermost.
 *
 * A {@link Plugin} is just a bundle of these that a dev installs in one call, so
 * third-party plugins (analytics, suppression, DKIM policy) are shareable.
 */

export type Awaitable<T> = T | Promise<T>;

/** Around-style middleware for `send()`. Call `next` to proceed. */
export type SendMiddleware = (
  message: EmailMessage,
  next: (message: EmailMessage) => Promise<SendResult>,
) => Promise<SendResult>;

export interface LifecycleHooks {
  /** Fires after a successful `send()`. */
  onSent?: (result: SendResult) => Awaitable<void>;
  /** Fires when a `send()` throws (the error is re-thrown to the caller regardless). */
  onError?: (error: unknown, message: EmailMessage) => Awaitable<void>;
  /** Fires for every normalized webhook event, after type-specific hooks. */
  onEmailEvent?: (event: EmailEvent) => Awaitable<void>;
  /** Fires for a `bounced` normalized webhook. */
  onBounced?: (event: EmailEvent) => Awaitable<void>;
  /** Fires for a `complained` (spam) normalized webhook. */
  onComplained?: (event: EmailEvent) => Awaitable<void>;
  /** Fires for an `unsubscribed` normalized webhook. */
  onUnsubscribed?: (event: EmailEvent) => Awaitable<void>;
}

/** A reusable bundle of hooks + middleware installed with one `use()` call. */
export interface Plugin extends LifecycleHooks {
  /** Identifies the plugin in logs/errors. */
  name: string;
  /** Send middleware contributed by this plugin. */
  sendMiddleware?: SendMiddleware;
}

type LifecycleName = keyof LifecycleHooks;

/**
 * Registry + dispatcher for hooks and middleware. Owned by the SDK; consumers
 * interact through `email.use(...)`, `email.on(...)`, and the middleware runner
 * used inside `send()`.
 */
export class HookRegistry {
  private readonly lifecycle = new Map<LifecycleName, Set<(...args: any[]) => Awaitable<void>>>();
  private readonly middleware: SendMiddleware[] = [];
  private readonly onError: HookErrorHandler;

  constructor(onError?: HookErrorHandler) {
    this.onError =
      onError ??
      ((err, hook) => {
        // eslint-disable-next-line no-console
        console.error(`[radon-email] hook "${hook}" failed:`, err);
      });
  }

  /** Register a single lifecycle hook. Returns an unsubscribe function. */
  on<E extends LifecycleName>(event: E, handler: NonNullable<LifecycleHooks[E]>): () => void {
    let set = this.lifecycle.get(event);
    if (!set) {
      set = new Set();
      this.lifecycle.set(event, set);
    }
    const fn = handler as (...args: any[]) => Awaitable<void>;
    set.add(fn);
    return () => void set?.delete(fn);
  }

  /** Register send middleware (outermost = first registered). */
  useMiddleware(mw: SendMiddleware): void {
    this.middleware.push(mw);
  }

  /** Install a plugin: wires up each hook it defines plus any middleware. */
  use(plugin: Plugin): void {
    const keys: LifecycleName[] = [
      "onSent",
      "onError",
      "onEmailEvent",
      "onBounced",
      "onComplained",
      "onUnsubscribed",
    ];
    for (const key of keys) {
      const handler = plugin[key];
      if (handler) this.on(key, handler as NonNullable<LifecycleHooks[typeof key]>);
    }
    if (plugin.sendMiddleware) this.useMiddleware(plugin.sendMiddleware);
  }

  /**
   * Run all registered send middleware around `core`, composing them as an onion
   * (first registered is the outermost wrapper).
   */
  runSendMiddleware(
    message: EmailMessage,
    core: (message: EmailMessage) => Promise<SendResult>,
  ): Promise<SendResult> {
    let next = core;
    for (let i = this.middleware.length - 1; i >= 0; i--) {
      const mw = this.middleware[i]!;
      const downstream = next;
      next = (msg: EmailMessage) => mw(msg, downstream);
    }
    return next(message);
  }

  /**
   * Dispatch a lifecycle hook to all its handlers. Isolated: a throwing handler
   * is reported via `onError` and never affects the caller or sibling handlers.
   */
  async emit<E extends LifecycleName>(
    event: E,
    ...args: Parameters<NonNullable<LifecycleHooks[E]>>
  ): Promise<void> {
    const set = this.lifecycle.get(event);
    if (!set || set.size === 0) return;
    await Promise.all(
      [...set].map(async (handler) => {
        try {
          await handler(...args);
        } catch (err) {
          this.onError(err, event);
        }
      }),
    );
  }
}
