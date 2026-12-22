import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../server.js';
import { query } from '../db/index.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  default: { query: vi.fn() },
}));

describe('Clients API Routes', () => {
  let adminToken;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'super-secret-test-jwt-key-32chars-long!';
    adminToken = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
  });

  describe('GET /api/clients', () => {
    it('returns 401 when unauthenticated', async () => {
      const res = await request(app).get('/api/clients');
      expect(res.status).toBe(401);
    });

    it('returns formatted client records for authenticated admin', async () => {
      const clientRow = {
        id: 'cli-1',
        name: 'Jane Smith',
        email: 'jane@example.com',
        phone: '+15551234567',
        status: 'Active',
        tier: 'Gold',
        historical_ltv: 45000,
        historical_bookings_count: 2,
        avatar: '/avatars/jane.jpg',
        preferences: {},
        passport: {},
        visa: {},
        emergency_contact: {},
        wallet_balance: 500,
        notes: '',
        travel_destination: 'Swiss Alps',
        travel_date: '2026-12-15',
        adults: 2,
        children: 1,
        logs: [],
        created_at: new Date()
      };

      query.mockResolvedValueOnce({ rows: [clientRow] });
      const res = await request(app)
        .get('/api/clients')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toHaveProperty('id', 'cli-1');
      expect(res.body[0]).toHaveProperty('name', 'Jane Smith');
      expect(res.body[0]).toHaveProperty('travelDestination', 'Swiss Alps');
      expect(res.body[0]).toHaveProperty('travelDate', '2026-12-15');
      expect(res.body[0]).toHaveProperty('adults', 2);
      expect(res.body[0]).toHaveProperty('children', 1);
    });

    it('defaults travelDestination/travelDate/adults/children cleanly when missing', async () => {
      query.mockResolvedValueOnce({
        rows: [{
          id: 'cli-2',
          name: 'John Minimal',
          email: 'minimal@example.com',
          phone: '+15551234568',
          status: 'Active',
          tier: 'Silver',
          historical_ltv: 0,
          historical_bookings_count: 0,
        }]
      });

      const res = await request(app)
        .get('/api/clients')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body[0]).toMatchObject({
        travelDestination: '',
        travelDate: '',
        adults: 1,
        children: 0,
      });
    });
  });

  describe('POST /api/clients & PUT /api/clients/:id (trip & traveller fields)', () => {
    it('accepts and persists travelDestination, travelDate, adults, children on POST /api/clients', async () => {
      query.mockResolvedValueOnce({
        rows: [{
          id: 'C-NEW',
          name: 'Aarav Mehta',
          email: 'aarav@example.com',
          phone: '+919876543210',
          status: 'Active',
          tier: 'Silver',
          historical_ltv: 0,
          historical_bookings_count: 0,
          travel_destination: 'Kenya / Masai Mara',
          travel_date: '2027-01-20',
          adults: 2,
          children: 2,
          logs: [],
        }]
      });

      const res = await request(app)
        .post('/api/clients')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Aarav Mehta',
          email: 'aarav@example.com',
          phone: '+919876543210',
          travelDestination: 'Kenya / Masai Mara',
          travelDate: '2027-01-20',
          adults: 2,
          children: 2,
        });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        travelDestination: 'Kenya / Masai Mara',
        travelDate: '2027-01-20',
        adults: 2,
        children: 2,
      });
    });

    it('rejects POST /api/clients when adults + children < 1', async () => {
      const res = await request(app)
        .post('/api/clients')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Aarav Mehta',
          email: 'aarav@example.com',
          phone: '+919876543210',
          adults: 0,
          children: 0,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/at least 1 guest/i);
    });

    it('rejects PUT /api/clients/:id when children is negative', async () => {
      const res = await request(app)
        .put('/api/clients/cli-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ children: -1 });

      expect(res.status).toBe(400);
      expect(res.body.field).toBe('children');
    });

    it('updates travelDestination, travelDate, adults, children on PUT /api/clients/:id', async () => {
      query.mockResolvedValueOnce({
        rows: [{
          id: 'cli-1',
          name: 'Jane Smith',
          email: 'jane@example.com',
          phone: '+15551234567',
          status: 'Active',
          tier: 'Gold',
          historical_ltv: 45000,
          historical_bookings_count: 2,
          adults: 1,
          children: 0,
          travel_destination: '',
          travel_date: null,
        }]
      });
      query.mockResolvedValueOnce({
        rows: [{
          id: 'cli-1',
          name: 'Jane Smith',
          email: 'jane@example.com',
          phone: '+15551234567',
          status: 'Active',
          tier: 'Gold',
          historical_ltv: 45000,
          historical_bookings_count: 2,
          adults: 3,
          children: 1,
          travel_destination: 'Amalfi Coast',
          travel_date: '2027-06-10',
        }]
      });

      const res = await request(app)
        .put('/api/clients/cli-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          travelDestination: 'Amalfi Coast',
          travelDate: '2027-06-10',
          adults: 3,
          children: 1,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        travelDestination: 'Amalfi Coast',
        travelDate: '2027-06-10',
        adults: 3,
        children: 1,
      });
    });
  });
});
