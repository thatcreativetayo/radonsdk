import { AllProvidersFailedError } from "../errors.js";
import type { StorageProvider } from "../core/provider.js";

/**
 * Multi-provider failover — a **Pro-only** feature.
 *
 * Given an ordered chain of providers, run an operation against each in turn
 * until one succeeds. If every provider fails, throw {@link AllProvidersFailedError}
 * carrying the individual errors in the order they were tried.
 *
 * This is intentionally a small, stateless helper rather than a provider itself:
 * `RadonStorage` resolves each configured slug to a live {@link StorageProvider}
 * and hands the chain here. Read operations (`getMetadata`, `download`, `exists`)
 * and writes (`upload`, `delete`) both flow through {@link runFailover} — the
 * facade decides which providers to include and in what order.
 */

/** One attempt's outcome, recorded for the aggregate error. */
export interface FailoverAttempt {
  provider: string;
  error: unknown;
}

/**
 * Try `operation` against each provider in `chain` until one resolves. Returns
 * the first success. Throws {@link AllProvidersFailedError} if all fail (or if
 * the chain is empty). The `onError` callback observes each failure — useful for
 * logging which provider fell over before failover kicked in.
 */
export async function runFailover<T>(
  chain: StorageProvider[],
  operation: (provider: StorageProvider) => Promise<T>,
  onError?: (attempt: FailoverAttempt) => void,
): Promise<T> {
  const failures: FailoverAttempt[] = [];
  for (const provider of chain) {
    try {
      return await operation(provider);
    } catch (error) {
      const attempt: FailoverAttempt = { provider: provider.name, error };
      failures.push(attempt);
      onError?.(attempt);
    }
  }
  throw new AllProvidersFailedError(failures);
}
