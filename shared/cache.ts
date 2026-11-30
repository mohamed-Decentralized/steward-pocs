/**
 * In-memory TTL cache with single-flight request deduplication so concurrent
 * renders share one upstream Steward API request and webhooks can invalidate
 * affected business slices immediately.
 */
export class TtlCache<V> {
  readonly #entries = new Map<string, { value: V; expiresAt: number }>();
  readonly #inflight = new Map<string, Promise<V>>();

  /** Returns a cached value if fresh, or coalesces concurrent loads for `key`. */
  async getOrLoad(key: string, ttlMs: number, loader: () => Promise<V>): Promise<V> {
    const now = Date.now();
    const hit = this.#entries.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }

    const pending = this.#inflight.get(key);
    if (pending) return pending;

    const promise = loader()
      .then((value) => {
        if (ttlMs > 0) {
          this.#entries.set(key, { value, expiresAt: Date.now() + ttlMs });
        }
        return value;
      })
      .finally(() => {
        this.#inflight.delete(key);
      });

    this.#inflight.set(key, promise);
    return promise;
  }

  /** Drops one cached key immediately. */
  invalidate(key: string): void {
    this.#entries.delete(key);
  }

  /** Drops all cached keys sharing `prefix` (for example `${business}:`). */
  invalidatePrefix(prefix: string): void {
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) {
        this.#entries.delete(key);
      }
    }
  }
}

/**
 * Cooldown gate for optional upstream endpoints (such as Sandbox Board posts
 * returning 503 unavailable) to avoid blocking every mutation on dead retries.
 */
export class CooldownGate {
  #openUntil = 0;

  /** Returns whether requests are currently paused in cooldown. */
  isOpen(now = Date.now()): boolean {
    return now < this.#openUntil;
  }

  /** Trips the cooldown window after an upstream unavailability error. */
  trip(cooldownMs = 5 * 60_000): void {
    this.#openUntil = Date.now() + cooldownMs;
  }

  /** Resets the gate back to normal closed state. */
  reset(): void {
    this.#openUntil = 0;
  }
}
