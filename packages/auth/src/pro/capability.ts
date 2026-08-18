import { AdapterCapabilityError } from "../errors.js";
import type { RadonAdapter } from "../types/adapter.js";

/**
 * Assert that the adapter implements an optional method, returning it bound.
 * Pro features that rely on optional adapter methods call this so a missing
 * capability produces a clear {@link AdapterCapabilityError} instead of a
 * "x is not a function" TypeError.
 */
export function requireAdapterMethod<K extends keyof RadonAdapter>(
  adapter: RadonAdapter,
  method: K,
  feature: string,
): NonNullable<RadonAdapter[K]> {
  const fn = adapter[method];
  if (typeof fn !== "function") {
    throw new AdapterCapabilityError(String(method), feature);
  }
  return fn.bind(adapter) as NonNullable<RadonAdapter[K]>;
}

/** Whether the adapter implements a given optional method. */
export function adapterSupports(adapter: RadonAdapter, method: keyof RadonAdapter): boolean {
  return typeof adapter[method] === "function";
}
