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

describe('Packages API Routes', () => {
  const sampleRow = {
    id: 'pkg-1',
    name: 'Kashmir Luxury Tour',
    duration: '6 Days / 5 Nights',
    region: 'Kashmir',
    base_price: 25000,
    cost_price: 18000,
    slots_booked: 2,
    slots_total: 10,
    trend: '+12%',
    inclusions_selection: {},
    hero_image: '/assets/kashmir.jpg',
    card_image: '/assets/kashmir_thumb.jpg',
    description: 'Beautiful Kashmir valley experience',
    highlights: ['Shikara ride'],
    inclusions: ['Breakfast'],
    exclusions: ['Flights'],
    itinerary: [],
    best_month: 'April',
    ctaBadge: 'Popular',
    is_bespoke: false,
    category: 'standard',
    category_ids: ['adventure'],
    tax_rate: 5,
    tax_inclusive: true
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'super-secret-test-jwt-key-32chars-long!';
  });

  describe('GET /api/packages', () => {
    it('returns packages without costPrice for unauthenticated users', async () => {
      query.mockResolvedValueOnce({ rows: [sampleRow] });
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      const res = await request(app).get('/api/packages');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toHaveProperty('price', 25000);
      expect(res.body[0]).not.toHaveProperty('costPrice');
    });

    it('returns packages with costPrice when valid admin token is present', async () => {
      query.mockResolvedValueOnce({ rows: [sampleRow] });
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .get('/api/packages')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body[0]).toHaveProperty('costPrice', 18000);
    });

    it('filters packages by region parameter', async () => {
      query.mockResolvedValueOnce({ rows: [sampleRow] });
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      const res = await request(app).get('/api/packages?region=Kashmir');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toHaveProperty('region', 'Kashmir');
    });
  });

  describe('GET /api/packages/:id', () => {
    it('returns a single package by id for public consumer', async () => {
      query.mockResolvedValueOnce({ rows: [sampleRow] });
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      const res = await request(app).get('/api/packages/pkg-1');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('id', 'pkg-1');
      expect(res.body).toHaveProperty('price', 25000);
      expect(res.body).not.toHaveProperty('costPrice');
    });

    it('returns package with admin fields when admin token is provided', async () => {
      query.mockResolvedValueOnce({ rows: [sampleRow] });
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .get('/api/packages/pkg-1')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('costPrice', 18000);
      expect(res.body).toHaveProperty('basePrice', 25000);
    });

    it('returns 404 when package is not found', async () => {
      query.mockResolvedValueOnce({ rows: [] });
      const res = await request(app).get('/api/packages/non-existent-id');
      expect(res.status).toBe(404);
      expect(res.body).toHaveProperty('error', 'Package not found');
    });
  });

  describe('Native Multi-Currency Public & Admin Shapes', () => {
    it('returns native USD price without INR fallback or usdPrice for public USD package', async () => {
      const usdRow = { ...sampleRow, id: 'pkg-usd', base_price: 2400, cost_price: 1800, currency: 'USD' };
      query.mockResolvedValueOnce({ rows: [usdRow] });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

      const res = await request(app).get('/api/packages');
      expect(res.status).toBe(200);
      expect(res.body[0]).toHaveProperty('price', 2400);
      expect(res.body[0]).toHaveProperty('currency', 'USD');
      expect(res.body[0]).not.toHaveProperty('usdPrice');
      expect(res.body[0]).not.toHaveProperty('originalPrice');
      expect(res.body[0]).not.toHaveProperty('costPrice');
    });

    it('returns native EUR price without INR fallback or usdPrice for public EUR package', async () => {
      const eurRow = { ...sampleRow, id: 'pkg-eur', base_price: 3100, cost_price: 2200, currency: 'EUR' };
      query.mockResolvedValueOnce({ rows: [eurRow] });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

      const res = await request(app).get('/api/packages/pkg-eur');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('price', 3100);
      expect(res.body).toHaveProperty('currency', 'EUR');
      expect(res.body).not.toHaveProperty('usdPrice');
      expect(res.body).not.toHaveProperty('originalPrice');
    });

    it('does not attach usdPrice to INR packages on public routes', async () => {
      query.mockResolvedValueOnce({ rows: [{ ...sampleRow, currency: 'INR' }] });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

      const res = await request(app).get('/api/packages');
      expect(res.status).toBe(200);
      expect(res.body[0]).toHaveProperty('price', 25000);
      expect(res.body[0]).toHaveProperty('currency', 'INR');
      expect(res.body[0]).not.toHaveProperty('usdPrice');
    });

    it('preserves basePrice, costPrice, and currency for admin token', async () => {
      const eurRow = { ...sampleRow, id: 'pkg-eur', base_price: 3100, cost_price: 2200, currency: 'EUR' };
      query.mockResolvedValueOnce({ rows: [eurRow] });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .get('/api/packages/pkg-eur')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('basePrice', 3100);
      expect(res.body).toHaveProperty('costPrice', 2200);
      expect(res.body).toHaveProperty('currency', 'EUR');
    });
  });

  describe('Package Cities Field', () => {
    it('maps cities array on GET /api/packages and defaults to empty array when null', async () => {
      query.mockResolvedValueOnce({
        rows: [
          { ...sampleRow, id: 'pkg-with-cities', cities: ['Srinagar', 'Gulmarg'] },
          { ...sampleRow, id: 'pkg-no-cities', cities: null }
        ]
      });
      query.mockResolvedValueOnce({ rows: [] });

      const res = await request(app).get('/api/packages');
      expect(res.status).toBe(200);
      expect(res.body[0].cities).toEqual(['Srinagar', 'Gulmarg']);
      expect(res.body[1].cities).toEqual([]);
    });

    it('normalizes and deduplicates cities on POST /api/packages', async () => {
      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      query.mockResolvedValueOnce({ rows: [] }); // settings query
      query.mockResolvedValueOnce({
        rows: [{ ...sampleRow, id: 'pkg-new', cities: ['Paris', 'Nice'] }]
      });

      const res = await request(app)
        .post('/api/packages')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'France Escape',
          duration: '5 Days',
          basePrice: 50000,
          region: 'Europe',
          country: 'France',
          cities: ['  Paris ', 'paris', '', 'Nice', 123]
        });

      expect(res.status).toBe(201);
      expect(res.body.cities).toEqual(['Paris', 'Nice']);
      const insertCall = query.mock.calls[1];
      expect(insertCall[1]).toContainEqual(['Paris', 'Nice']);
    });

    it('maps year badge on GET and trims year on POST /api/packages', async () => {
      query.mockResolvedValueOnce({
        rows: [{ ...sampleRow, id: 'pkg-year', year: '2026-27' }]
      });
      query.mockResolvedValueOnce({ rows: [] });

      const getRes = await request(app).get('/api/packages');
      expect(getRes.status).toBe(200);
      expect(getRes.body[0].year).toBe('2026-27');

      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      query.mockResolvedValueOnce({ rows: [] });
      query.mockResolvedValueOnce({
        rows: [{ ...sampleRow, id: 'pkg-year-new', year: '2027' }]
      });

      const postRes = await request(app)
        .post('/api/packages')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Japan Spring',
          duration: '7 Days',
          basePrice: 80000,
          region: 'Asia',
          year: ' 2027 '
        });

      expect(postRes.status).toBe(201);
      expect(postRes.body.year).toBe('2027');
      const insertCall = query.mock.calls[3];
      expect(insertCall[1][insertCall[1].length - 2]).toBe('2027');
    });

    it('maps compareAtPrice on GET and validates/persists compareAtPrice on POST', async () => {
      query.mockResolvedValueOnce({
        rows: [{ ...sampleRow, id: 'pkg-disc', base_price: 25000, compare_at_price: 30000 }]
      });
      query.mockResolvedValueOnce({ rows: [] });

      const getRes = await request(app).get('/api/packages');
      expect(getRes.status).toBe(200);
      expect(getRes.body[0].compareAtPrice).toBe(30000);

      const token = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      const badRes = await request(app)
        .post('/api/packages')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Bad', duration: '3 Days', basePrice: 1000, compareAtPrice: -50, region: 'Asia' });
      expect(badRes.status).toBe(400);
    });
  });
});
