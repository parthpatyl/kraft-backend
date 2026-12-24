import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { generateShortRef, formatDisplayRef } from '../src/utils/shortRef.js';
import { query } from '../db/index.js';
import app from '../server.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  formatPgError: (e) => e?.message || 'err',
  default: { query: vi.fn(), on: vi.fn() },
  migrationsReady: Promise.resolve(),
}));

describe('QA Feedback Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long';
  });

  it('generates short uppercase reference aliases and formats legacy UUID fallbacks', () => {
    const ref = generateShortRef('BK');
    expect(ref).toMatch(/^BK-[0-9A-F]{6}$/);
    expect(formatDisplayRef('BK-97111dd3-c7cb-43ec-87af-004a04d20114', 'BK-8F3A2C')).toBe('BK-8F3A2C');
    expect(formatDisplayRef('BK-97111dd3-c7cb-43ec-87af-004a04d20114', null)).toBe('BK-97111DD3');
    expect(formatDisplayRef('ENQ-MY1ZQG95-C4372D', null)).toBe('ENQ-C4372D');
  });

  it('DELETE /api/enquiries/:id is restricted to admin (delete:bookings)', async () => {
    const salesToken = jwt.sign({ id: 2, role: 'sales', email: 'sales@kraft.com' }, process.env.JWT_SECRET);
    const adminToken = jwt.sign({ id: 1, role: 'admin', email: 'admin@kraft.com' }, process.env.JWT_SECRET);

    const forbidden = await request(app)
      .delete('/api/enquiries/ENQ-8F3A2C')
      .set('Authorization', `Bearer ${salesToken}`);
    expect(forbidden.status).toBe(403);

    query.mockResolvedValueOnce({ rows: [{ id: 'ENQ-FULL-1', short_ref: 'ENQ-8F3A2C' }] });
    const ok = await request(app)
      .delete('/api/enquiries/ENQ-8F3A2C')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.shortRef).toBe('ENQ-8F3A2C');
  });

  it('POST /api/group-departures rejects duplicate package + date range with 409', async () => {
    const adminToken = jwt.sign({ id: 1, role: 'admin', email: 'admin@kraft.com' }, process.env.JWT_SECRET);
    query.mockResolvedValueOnce({ rows: [{ id: 42 }] });

    const res = await request(app)
      .post('/api/group-departures')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        packageId: 'PKG-VN',
        title: 'Vietnam Batch',
        departureDate: '2027-02-11',
        returnDate: '2027-02-18',
        slotsTotal: 20,
      });

    expect(res.status).toBe(409);
    expect(res.body.existingId).toBe(42);
  });
});
