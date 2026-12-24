import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { MemoryCache, appCache } from '../src/utils/cache.js';
import { CircuitBreaker, CircuitBreakerOpenError } from '../src/utils/circuitBreaker.js';
import { parsePagination, buildPaginatedResponse } from '../src/utils/pagination.js';
import { getLatencyMetrics, resetLatencyMetrics } from '../middleware/observability.js';
import { query } from '../db/index.js';
import app from '../server.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  formatPgError: (e) => e?.message || 'err',
  default: { query: vi.fn(), on: vi.fn() },
  migrationsReady: Promise.resolve(),
}));

describe('Production Readiness — Utilities & Middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appCache.clear();
    resetLatencyMetrics();
  });

  it('MemoryCache caches values, expires after TTL, and invalidates by prefix', async () => {
    const cache = new MemoryCache({ maxEntries: 3 });
    cache.set('packages:public:all', [1, 2], 5000);
    cache.set('packages:public:asia', [3], 5000);
    cache.set('settings:public', { name: 'Kraft' }, 5000);

    expect(cache.get('packages:public:all')).toEqual([1, 2]);
    expect(cache.get('missing')).toBeUndefined();

    // Evicts oldest when exceeding maxEntries
    cache.set('extra:1', 'x', 5000);
    expect(cache.stats().entries).toBe(3);

    cache.invalidatePrefix('packages:');
    expect(cache.get('packages:public:all')).toBeUndefined();
    expect(cache.get('packages:public:asia')).toBeUndefined();
    expect(cache.get('extra:1')).toBe('x');

    // TTL expiration
    cache.set('short', 'val', 10);
    await new Promise((r) => setTimeout(r, 25));
    expect(cache.get('short')).toBeUndefined();
  });

  it('CircuitBreaker opens after threshold failures and recovers on half-open success', async () => {
    const breaker = new CircuitBreaker('test-api', {
      failureThreshold: 2,
      cooldownMs: 30,
      timeoutMs: 500,
    });

    await expect(breaker.exec(() => Promise.reject(new Error('boom-1')))).rejects.toThrow('boom-1');
    expect(breaker.state).toBe('CLOSED');

    await expect(breaker.exec(() => Promise.reject(new Error('boom-2')))).rejects.toThrow('boom-2');
    expect(breaker.state).toBe('OPEN');

    await expect(breaker.exec(() => Promise.resolve('ok'))).rejects.toBeInstanceOf(CircuitBreakerOpenError);

    await new Promise((r) => setTimeout(r, 40));
    const res = await breaker.exec(() => Promise.resolve('recovered'));
    expect(res).toBe('recovered');
    expect(breaker.state).toBe('CLOSED');
  });

  it('parsePagination preserves opt-in behavior and caps limit at 100', () => {
    expect(parsePagination({})).toEqual({ enabled: false, page: 1, limit: 20, offset: 0 });
    expect(parsePagination({ page: '2', limit: '250' })).toEqual({
      enabled: true,
      page: 2,
      limit: 100,
      offset: 100,
    });
    expect(buildPaginatedResponse(['a', 'b'], 25, { page: 2, limit: 10 })).toEqual({
      data: ['a', 'b'],
      pagination: { page: 2, limit: 10, total: 25, totalPages: 3 },
    });
  });

  it('attaches X-Request-Id, serves /api/stats/metrics to admin, and supports opt-in pagination on /api/packages', async () => {
    process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long';
    const adminToken = jwt.sign({ id: 1, role: 'admin', email: 'admin@kraft.com' }, process.env.JWT_SECRET);

    // 1. Paginated /api/packages
    query
      .mockResolvedValueOnce({
        rows: [
          { id: 'PKG-1', name: 'Bali', duration: '5D', base_price: 50000, region: 'Asia', slots_booked: 2, slots_total: 10, category_ids: [] },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 83 } }] })
      .mockResolvedValueOnce({ rows: [{ total: 12 }] });

    const pkgRes = await request(app).get('/api/packages?page=1&limit=1');
    expect(pkgRes.status).toBe(200);
    expect(pkgRes.headers['x-request-id']).toBeTruthy();
    expect(pkgRes.body).toHaveProperty('data');
    expect(pkgRes.body.data).toHaveLength(1);
    expect(pkgRes.body.pagination).toEqual({ page: 1, limit: 1, total: 12, totalPages: 12 });

    // 2. Metrics endpoint requires auth & returns P95 latency + cache + breakers
    const unauthMetrics = await request(app).get('/api/stats/metrics');
    expect(unauthMetrics.status).toBe(401);

    const metricsRes = await request(app)
      .get('/api/stats/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body).toHaveProperty('latency.p95Ms');
    expect(metricsRes.body).toHaveProperty('cache.entries');
    expect(Array.isArray(metricsRes.body.circuitBreakers)).toBe(true);
    expect(getLatencyMetrics().totalRequests).toBeGreaterThanOrEqual(2);
  });
});
