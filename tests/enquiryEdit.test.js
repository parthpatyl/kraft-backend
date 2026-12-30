import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../server.js';
import { query, getClient } from '../db/index.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  default: { query: vi.fn() },
}));

vi.mock('../src/services/emailService.js', () => ({
  sendEmail: vi.fn().mockResolvedValue({ messageId: 'mock-msg-id' }),
  verifyConnection: vi.fn().mockResolvedValue(true),
  verifyConnectionDetailed: vi.fn().mockResolvedValue({ ok: true }),
  createTransporter: vi.fn().mockResolvedValue({}),
}));

vi.mock('../src/services/emailQueue.js', () => ({
  processEnquiryEmails: vi.fn().mockResolvedValue(undefined),
  getQueueStats: vi.fn().mockResolvedValue({ completed: 0, failed: 0, pending: 0, active: 0, redis: 'connected' }),
}));

describe('PATCH /api/enquiries/:id', () => {
  const secret = 'super-secret-test-jwt-key-32chars-long!';
  const adminToken = jwt.sign({ id: 1, role: 'admin' }, secret);
  const viewerToken = jwt.sign({ id: 2, role: 'viewer' }, secret);

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = secret;
  });

  it('rejects unauthenticated requests with 401 and viewer role with 403', async () => {
    const unauth = await request(app)
      .patch('/api/enquiries/ENQ-12345')
      .send({ destination: 'Bali' });
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .patch('/api/enquiries/ENQ-12345')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ destination: 'Bali' });
    expect(forbidden.status).toBe(403);
  });

  it('validates partial payload and rejects empty body or invalid fields', async () => {
    const emptyRes = await request(app)
      .patch('/api/enquiries/ENQ-12345')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(emptyRes.status).toBe(400);

    const badEmail = await request(app)
      .patch('/api/enquiries/ENQ-12345')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'not-an-email' });
    expect(badEmail.status).toBe(400);

    const badStatus = await request(app)
      .patch('/api/enquiries/ENQ-12345')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'bogus_status' });
    expect(badStatus.status).toBe(400);
  });

  it('returns 404 when enquiry does not exist', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .patch('/api/enquiries/ENQ-MISSING')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ destination: 'Switzerland' });

    expect(res.status).toBe(404);
  });

  it('partially updates an ENQ-* enquiry, allows clearing travelDate, and preserves omitted fields', async () => {
    const existingRow = {
      id: 'ENQ-ABC123',
      short_ref: 'ENQ-1001',
      name: 'Aarav Mehta',
      email: 'aarav@example.com',
      phone: '+919876543210',
      destination: 'Bali',
      travel_date: '2026-09-10',
      guests: 2,
      adults: 2,
      children: 0,
      notes: 'Original note',
      preferences: { accommodations: '5-Star Luxury' },
      status: 'logged',
      lead_source: 'Instagram',
      referral_name: null,
      submitted_at: '2026-08-01T10:00:00.000Z',
    };

    query.mockResolvedValueOnce({ rows: [existingRow] });

    const mockDbClient = {
      query: vi.fn().mockImplementation((sql, params) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('UPDATE enquiries')) {
          return Promise.resolve({
            rows: [{
              ...existingRow,
              destination: params[3],
              travel_date: params[4],
              guests: params[5],
              adults: params[6],
              children: params[7],
              notes: params[8],
              preferences: JSON.parse(params[9]),
              status: params[10],
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: vi.fn(),
    };
    getClient.mockResolvedValueOnce(mockDbClient);

    const res = await request(app)
      .patch('/api/enquiries/ENQ-ABC123')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        destination: 'Swiss Alps',
        travelDate: null,
        adults: 2,
        children: 1,
        childAges: [6],
        notes: 'Updated note',
        status: 'proposing',
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toMatchObject({
      id: 'ENQ-ABC123',
      name: 'Aarav Mehta',
      email: 'aarav@example.com',
      phone: '+919876543210',
      destination: 'Swiss Alps',
      travelDate: null,
      guests: 3,
      adults: 2,
      children: 1,
      childAges: [6],
      notes: 'Updated note',
      status: 'proposing',
    });
    expect(mockDbClient.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE bookings'), expect.anything());
    expect(mockDbClient.release).toHaveBeenCalled();
  });

  it('syncs shared fields to linked bookings row when editing a BK-* enquiry', async () => {
    const existingBkRow = {
      id: 'BK-998877',
      short_ref: 'BK-9988',
      name: 'Maya Kapoor',
      email: 'maya@example.com',
      phone: '+919988776655',
      destination: 'Maldives',
      travel_date: '2026-10-15',
      guests: 2,
      adults: 2,
      children: 0,
      notes: '',
      preferences: null,
      status: 'logged',
      lead_source: 'Direct/Other',
      referral_name: null,
      submitted_at: '2026-08-05T12:00:00.000Z',
    };

    query.mockResolvedValueOnce({ rows: [existingBkRow] });

    const mockDbClient = {
      query: vi.fn().mockImplementation((sql, params) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('UPDATE enquiries')) {
          return Promise.resolve({
            rows: [{
              ...existingBkRow,
              name: params[0],
              destination: params[3],
              travel_date: params[4],
              guests: params[5],
              adults: params[6],
              children: params[7],
              notes: params[8],
              lead_source: params[11],
              referral_name: params[12],
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: vi.fn(),
    };
    getClient.mockResolvedValueOnce(mockDbClient);

    const res = await request(app)
      .patch('/api/enquiries/BK-998877')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Maya Kapoor-Singh',
        destination: 'Maldives Overwater Villa',
        travelDate: '2026-11-01',
        leadSource: 'Referral',
        referralName: 'Rohan',
        notes: 'Anniversary setup',
      });

    expect(res.status).toBe(200);
    const bookingUpdateCall = mockDbClient.query.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('UPDATE bookings')
    );
    expect(bookingUpdateCall).toBeTruthy();
    expect(bookingUpdateCall[1]).toEqual([
      'Maya Kapoor-Singh',
      'Maldives Overwater Villa',
      true,
      '2026-11-01',
      2,
      2,
      0,
      '[]',
      'Anniversary setup',
      'Referral',
      'Rohan',
      'BK-998877',
    ]);
  });
});
