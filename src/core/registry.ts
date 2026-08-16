import { ProviderNotFoundError } from "../errors.js";
import type { ProviderConstructor } from "./provider.js";

/**
 * Provider registry + lazy loading.
 *
 * A provider "loader" is a function that dynamically `import()`s an adapter
 * module and returns its constructor. Because loaders are only invoked when a
 * provider is actually used, a dev who configures Stripe + Paystack never
 * executes — or bundles, under a code-splitting bundler — the Alipay or Coinbase
 * adapters. This is how one package stays lean instead of eagerly pulling in 30
 * adapters' worth of code and optional SDKs.
 *
 * Built-in adapters register themselves here (added per build phase). Advanced
 * users add their own with {@link registerProvider}, implementing the
 * {@link PaymentProvider} interface for a provider Radon doesn't ship.
 */
export type ProviderLoader = () => Promise<ProviderConstructor>;

const builtins = new Map<string, ProviderLoader>();
const custom = new Map<string, ProviderLoader>();

/**
 * Register a bring-your-own provider (or override a built-in) by slug. The
 * loader is called at most once; the resolved constructor is cached by the SDK.
 *
 * @example
 * registerProvider("my-psp", async () => (await import("./my-psp.js")).MyPspProvider);
 */
export function registerProvider(slug: string, loader: ProviderLoader): void {
  custom.set(slug.toLowerCase(), loader);
}

/** Internal: built-in adapters call this at module load to self-register. */
export function registerBuiltin(slug: string, loader: ProviderLoader): void {
  builtins.set(slug.toLowerCase(), loader);
}

/** Resolve a loader for a slug (custom registrations win over built-ins). */
export function getProviderLoader(slug: string): ProviderLoader {
  const key = slug.toLowerCase();
  const loader = custom.get(key) ?? builtins.get(key);
  if (!loader) throw new ProviderNotFoundError(slug, knownProviders());
  return loader;
}

/** True if a slug can be resolved (built-in or custom). */
export function hasProvider(slug: string): boolean {
  const key = slug.toLowerCase();
  return custom.has(key) || builtins.has(key);
}

/** All registered provider slugs (built-in + custom), sorted. */
export function knownProviders(): string[] {
  return [...new Set([...builtins.keys(), ...custom.keys()])].sort();
}
