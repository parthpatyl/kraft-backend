import crypto from 'crypto';
import logger from '../src/utils/logger.js';

const MAX_SAMPLES = 1000;
const latencySamples = [];
let totalRequests = 0;
let totalErrors = 0;

function normalizeRouteKey(req) {
  const path = req.baseUrl ? `${req.baseUrl}${req.route?.path || ''}` : (req.path || '/');
  return `${req.method} ${path}`.replace(/\/+$/, '') || `${req.method} /`;
}

function recordLatency(routeKey, durationMs, statusCode) {
  totalRequests += 1;
  if (statusCode >= 500) totalErrors += 1;
  if (latencySamples.length >= MAX_SAMPLES) {
    latencySamples.shift();
  }
  latencySamples.push({ routeKey, durationMs, statusCode });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function getLatencyMetrics() {
  const durations = latencySamples.map((s) => s.durationMs).sort((a, b) => a - b);
  const byRoute = {};
  for (const sample of latencySamples) {
    if (!byRoute[sample.routeKey]) byRoute[sample.routeKey] = [];
    byRoute[sample.routeKey].push(sample.durationMs);
  }

  const routes = {};
  for (const [key, vals] of Object.entries(byRoute)) {
    const sorted = [...vals].sort((a, b) => a - b);
    routes[key] = {
      count: sorted.length,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
    };
  }

  return {
    totalRequests,
    totalErrors,
    sampleWindow: durations.length,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    p99Ms: percentile(durations, 99),
    routes,
  };
}

export function resetLatencyMetrics() {
  latencySamples.length = 0;
  totalRequests = 0;
  totalErrors = 0;
}

/**
 * Attaches X-Request-Id correlation header, records rolling P50/P95/P99 latency,
 * logs structured request completion, and enforces a global request timeout.
 */
export function requestObservability({ timeoutMs = 30_000 } = {}) {
  return (req, res, next) => {
    const incomingId = req.headers['x-request-id'];
    const requestId = (typeof incomingId === 'string' && /^[a-zA-Z0-9._-]{4,64}$/.test(incomingId))
      ? incomingId
      : crypto.randomUUID();

    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startNs = process.hrtime.bigint();
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (!res.headersSent) {
            logger.error('Request timeout exceeded', {
              requestId,
              method: req.method,
              url: req.originalUrl || req.url,
              timeoutMs,
            });
            res.status(504).json({ error: 'Request timed out', requestId });
          }
        }, timeoutMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    res.on('finish', () => {
      if (timer) clearTimeout(timer);
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      const routeKey = normalizeRouteKey(req);
      recordLatency(routeKey, durationMs, res.statusCode);

      if (process.env.NODE_ENV !== 'test' && !timedOut) {
        logger.info('HTTP Request', {
          requestId,
          method: req.method,
          url: req.originalUrl || req.url,
          status: res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
        });
      }
    });

    res.on('close', () => {
      if (timer) clearTimeout(timer);
    });

    next();
  };
}
