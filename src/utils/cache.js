/**
 * Lightweight bounded in-memory TTL cache with prefix invalidation.
 * Designed for single-node GoDaddy Node.js hosting without Redis,
 * with cache hit/miss counters for observability.
 */

const DEFAULT_MAX_ENTRIES = 500;

class MemoryCache {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, enabled = true } = {}) {
    this.maxEntries = maxEntries;
    this.enabled = enabled;
    this.store = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    if (!this.enabled) return undefined;
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh insertion order for basic LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = 60_000) {
    if (!this.enabled || ttlMs <= 0) return;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  del(key) {
    return this.store.delete(key);
  }

  invalidatePrefix(prefix) {
    let removed = 0;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this.store.clear();
  }

  stats() {
    const now = Date.now();
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.store.delete(key);
      }
    }
    const total = this.hits + this.misses;
    return {
      entries: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
    };
  }
}

export const appCache = new MemoryCache({ enabled: process.env.NODE_ENV !== 'test' });
export { MemoryCache };
export default appCache;
