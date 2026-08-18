import type {
  ChargeInput,
  ChargeResult,
  NormalizedEvent,
  RefundResult,
  SubscriptionResult,
} from "../core/types.js";
import type { HookErrorHandler } from "../core/config.js";

/**
 * Plugin / hook system — the customization layer and the actual differentiator.
 *
 * Hooks are composable **middleware**, not hardcoded callbacks. Two kinds:
 *
 *  - **Lifecycle hooks** (`onPaymentSucceeded`, `onSubscriptionCancelled`, …)
 *    fire after an operation completes or when a matching normalized webhook
 *    arrives. Many can be registered; they run in registration order and their
 *    failures are isolated (reported via `onHookError`, never breaking payments).
 *
 *  - **Charge middleware** wraps `charge()` with an around-style
 *    `(input, next) => next(input)` signature, so a plugin can mutate the input
 *    (add metadata, enforce limits), short-circuit, or post-process the result.
 *    Middleware composes like an onion — first registered is outermost.
 *
 * A {@link Plugin} is just a bundle of these that a dev installs in one call,
 * so third-party plugins (fraud checks, analytics, tax) are shareable.
 */

export type Awaitable<T> = T | Promise<T>;

/** Around-style middleware for `charge()`. Call `next` to proceed. */
export type ChargeMiddleware = (
  input: ChargeInput,
  next: (input: ChargeInput) => Promise<ChargeResult>,
) => Promise<ChargeResult>;

export interface LifecycleHooks {
  onPaymentSucceeded?: (result: ChargeResult) => Awaitable<void>;
  onPaymentFailed?: (result: ChargeResult) => Awaitable<void>;
  onRefundIssued?: (result: RefundResult) => Awaitable<void>;
  onSubscriptionCreated?: (result: SubscriptionResult) => Awaitable<void>;
  onSubscriptionCancelled?: (id: string) => Awaitable<void>;
  /** Fires for every normalized webhook event, after type-specific hooks. */
  onWebhookEvent?: (event: NormalizedEvent) => Awaitable<void>;
  /** Fires for a `dispute.opened` normalized webhook. */
  onDisputeOpened?: (event: NormalizedEvent) => Awaitable<void>;
  /** Fires for an `invoice.paid` normalized webhook. */
  onInvoicePaid?: (event: NormalizedEvent) => Awaitable<void>;
}

/** A reusable bundle of hooks + middleware installed with one `use()` call. */
export interface Plugin extends LifecycleHooks {
  /** Identifies the plugin in logs/errors. */
  name: string;
  /** Charge middleware contributed by this plugin. */
  chargeMiddleware?: ChargeMiddleware;
}

type LifecycleName = keyof LifecycleHooks;

/**
 * Registry + dispatcher for hooks and middleware. Owned by the SDK; consumers
 * interact through `payments.use(...)`, `payments.on(...)`, and the middleware
 * runner used inside `charge()`.
 */
export class HookRegistry {
  private readonly lifecycle = new Map<LifecycleName, Set<(arg: never) => Awaitable<void>>>();
  private readonly middleware: ChargeMiddleware[] = [];
  private readonly onError: HookErrorHandler;

  constructor(onError?: HookErrorHandler) {
    this.onError =
      onError ??
      ((err, hook) => {
        // eslint-disable-next-line no-console
        console.error(`[radon-payments] hook "${hook}" failed:`, err);
      });
  }

  /** Register a single lifecycle hook. Returns an unsubscribe function. */
  on<E extends LifecycleName>(event: E, handler: NonNullable<LifecycleHooks[E]>): () => void {
    let set = this.lifecycle.get(event);
    if (!set) {
      set = new Set();
      this.lifecycle.set(event, set);
    }
    const fn = handler as (arg: never) => Awaitable<void>;
    set.add(fn);
    return () => void set?.delete(fn);
  }

  /** Register charge middleware (outermost = first registered). */
  useMiddleware(mw: ChargeMiddleware): void {
    this.middleware.push(mw);
  }

  /** Install a plugin: wires up each hook it defines plus any middleware. */
  use(plugin: Plugin): void {
    const keys: LifecycleName[] = [
      "onPaymentSucceeded",
      "onPaymentFailed",
      "onRefundIssued",
      "onSubscriptionCreated",
      "onSubscriptionCancelled",
      "onWebhookEvent",
      "onDisputeOpened",
      "onInvoicePaid",
    ];
    for (const key of keys) {
      const handler = plugin[key];
      if (handler) this.on(key, handler as NonNullable<LifecycleHooks[typeof key]>);
    }
    if (plugin.chargeMiddleware) this.useMiddleware(plugin.chargeMiddleware);
  }

  /**
   * Run all registered charge middleware around `core`, composing them as an
   * onion (first registered is the outermost wrapper).
   */
  runChargeMiddleware(
    input: ChargeInput,
    core: (input: ChargeInput) => Promise<ChargeResult>,
  ): Promise<ChargeResult> {
    let next = core;
    for (let i = this.middleware.length - 1; i >= 0; i--) {
      const mw = this.middleware[i]!;
      const downstream = next;
      next = (inp: ChargeInput) => mw(inp, downstream);
    }
    return next(input);
  }

  /**
   * Dispatch a lifecycle hook to all its handlers. Isolated: a throwing handler
   * is reported via `onError` and never affects the caller or sibling handlers.
   */
  async emit<E extends LifecycleName>(
    event: E,
    arg: Parameters<NonNullable<LifecycleHooks[E]>>[0],
  ): Promise<void> {
    const set = this.lifecycle.get(event);
    if (!set || set.size === 0) return;
    await Promise.all(
      [...set].map(async (handler) => {
        try {
          await (handler as (a: typeof arg) => Awaitable<void>)(arg);
        } catch (err) {
          this.onError(err, event);
        }
      }),
    );
  }
}
