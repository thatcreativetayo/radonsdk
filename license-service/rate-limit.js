/**
 * Per-IP sliding-window rate limiter for the public /verify route.
 *
 * In-memory (a Map of IP → timestamps). Adequate and correct for a single
 * Render instance: it stops someone hammering /verify to brute-force/enumerate
 * valid keys. Counters reset on restart, which is fine for rate limiting.
 *
 * If you ever run multiple instances behind a load balancer, move this to a
 * shared store (e.g. a Mongo TTL collection) — the interface is the same.
 */
export function createRateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map(); // ip → number[] (timestamps within the window)

  // Periodically evict empty entries so the Map doesn't grow unbounded.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, times] of hits) {
      const kept = times.filter((t) => t > cutoff);
      if (kept.length === 0) hits.delete(ip);
      else hits.set(ip, kept);
    }
  }, windowMs);
  if (typeof sweep.unref === "function") sweep.unref();

  return {
    /** Returns true if the request is allowed, false if rate-limited. */
    allow(ip) {
      const now = Date.now();
      const cutoff = now - windowMs;
      const times = (hits.get(ip) ?? []).filter((t) => t > cutoff);
      if (times.length >= max) {
        hits.set(ip, times);
        return false;
      }
      times.push(now);
      hits.set(ip, times);
      return true;
    },
    stop() {
      clearInterval(sweep);
    },
  };
}
