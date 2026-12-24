import logger from './logger.js';

/**
 * Lightweight 3-state Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN)
 * for external network calls (Resend, Brevo, Open-Meteo, Google JWKS).
 */

const breakers = new Map();

export class CircuitBreakerOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`Circuit breaker "${name}" is OPEN; retry after ${Math.ceil(retryAfterMs / 1000)}s`);
    this.name = 'CircuitBreakerOpenError';
    this.code = 'CIRCUIT_OPEN';
    this.status = 503;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  constructor(name, { failureThreshold = 5, cooldownMs = 30_000, timeoutMs = 10_000 } = {}) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.timeoutMs = timeoutMs;
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.lastError = null;
    this.lastSuccessAt = null;
  }

  async exec(fn, { timeoutMs = this.timeoutMs } = {}) {
    const now = Date.now();
    if (this.state === 'OPEN') {
      const elapsed = now - this.openedAt;
      if (elapsed < this.cooldownMs) {
        throw new CircuitBreakerOpenError(this.name, this.cooldownMs - elapsed);
      }
      this.state = 'HALF_OPEN';
    }

    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fn()),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`${this.name} timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      clearTimeout(timer);
      this.onSuccess();
      return result;
    } catch (err) {
      clearTimeout(timer);
      this.onFailure(err);
      throw err;
    }
  }

  onSuccess() {
    this.failures = 0;
    this.state = 'CLOSED';
    this.lastError = null;
    this.lastSuccessAt = new Date().toISOString();
  }

  onFailure(err) {
    this.failures += 1;
    this.lastError = err?.message || 'Unknown error';
    if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
      logger.warn('Circuit breaker opened', {
        breaker: this.name,
        failures: this.failures,
        error: this.lastError,
      });
    }
  }

  snapshot() {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      failureThreshold: this.failureThreshold,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
    };
  }
}

export function getBreaker(name, options) {
  if (!breakers.has(name)) {
    breakers.set(name, new CircuitBreaker(name, options));
  }
  return breakers.get(name);
}

export function getAllBreakerSnapshots() {
  return Array.from(breakers.values()).map((b) => b.snapshot());
}
