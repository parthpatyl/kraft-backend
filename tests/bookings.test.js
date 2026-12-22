import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../server.js';
import { query, getClient } from '../db/index.js';
import { sendEmail } from '../src/services/emailService.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  default: { query: vi.fn() },
}));

vi.mock('../src/services/emailService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    sendEmail: vi.fn().mockResolvedValue({ messageId: 'mock-id' }),
  };
});

describe('Bookings API Routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'super-secret-test-jwt-key-32chars-long!';
  });

  describe('POST /api/bookings/inquiry', () => {
    it('returns 400 when required fields are missing', async () => {
      const res = await request(app).post('/api/bookings/inquiry').send({});
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'Name is required');
    });

    it('returns 400 when email format is invalid', async () => {
      const res = await request(app).post('/api/bookings/inquiry').send({
        name: 'John Doe',
        email: 'invalid-email',
        phone: '+15550192831',
        packageId: 'pkg-1',
        startDate: '2026-10-01',
        endDate: '2026-10-05'
      });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'A valid email is required');
    });

    it('returns 400 when phone number format is invalid', async () => {
      const res = await request(app).post('/api/bookings/inquiry').send({
        name: 'John Doe',
        email: 'john@example.com',
        phone: '12345',
        packageId: 'pkg-1',
        startDate: '2026-10-01',
        endDate: '2026-10-05'
      });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'A valid phone number is required (country code + at least 7 digits)');
    });
  });

  describe('GET /api/bookings', () => {
    it('returns bookings with departureId mapped properly', async () => {
      const adminToken = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      query.mockResolvedValueOnce({
        rows: [{
          id: 'BK-1',
          client_name: 'Jane Doe',
          client_id: 'C-1',
          package_name: 'Goa Holiday',
          package_id: 'pkg-goa',
          departure_id: 5,
          amount: 50000,
          tax_amount: 2500,
          net_amount: 52500,
          departure_date: '2026-11-01',
          status: 'Confirmed',
          agent: 'Agent 1',
          guests: 2
        }]
      });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 0 } }] });

      const res = await request(app)
        .get('/api/bookings')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toHaveProperty('departureId', 5);
      expect(res.body[0]).toHaveProperty('client', 'Jane Doe');
      expect(res.body[0]).toHaveProperty('package', 'Goa Holiday');
      expect(res.body[0]).toHaveProperty('currency', 'INR');
    });

    it('maps package_currency (USD/EUR) and restricts usdAmount conversion to INR bookings only', async () => {
      const adminToken = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      query.mockResolvedValueOnce({
        rows: [
          {
            id: 'BK-EUR',
            client_name: 'Elena',
            package_name: 'Swiss Alps',
            package_id: 'pkg-eur',
            package_currency: 'EUR',
            amount: 2000,
            tax_amount: 100,
            net_amount: 2100,
            discount_value: 0,
            departure_date: '2027-05-01',
            status: 'Confirmed',
            guests: 2,
          },
          {
            id: 'BK-INR',
            client_name: 'Aarav',
            package_name: 'Goa Holiday',
            package_id: 'pkg-inr',
            package_currency: 'INR',
            amount: 85000,
            tax_amount: 4250,
            net_amount: 89250,
            discount_value: 0,
            departure_date: '2027-06-01',
            status: 'Confirmed',
            guests: 2,
          },
        ]
      });
      query.mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85 } }] });

      const res = await request(app)
        .get('/api/bookings')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body[0]).toHaveProperty('currency', 'EUR');
      expect(res.body[0]).not.toHaveProperty('usdAmount');
      expect(res.body[0]).not.toHaveProperty('usdNetAmount');

      expect(res.body[1]).toHaveProperty('currency', 'INR');
      expect(res.body[1]).toHaveProperty('usdAmount', 1000);
      expect(res.body[1]).toHaveProperty('usdNetAmount', 1050);
    });
  });

  describe('Adults, Children & Package Currency in Inquiries & Conversion', () => {
    it('POST /api/bookings/inquiry computes guests = adults + children, updates client trip fields, and formats email in package currency (€)', async () => {
      query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes('FROM packages WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'pkg-eur',
              name: 'Swiss Alps Escape',
              base_price: 2000,
              tax_rate: 5,
              currency: 'EUR',
              duration: '7 Days',
              is_bespoke: false,
            }]
          });
        }
        if (typeof text === 'string' && text.includes("FROM settings WHERE key = 'agency_settings'")) {
          return Promise.resolve({ rows: [{ value: { group_discount_enabled: false, inrToUsdRate: 85 } }] });
        }
        return Promise.resolve({ rows: [] });
      });

      let clientInsertParams = null;
      let bookingInsertParams = null;
      const mockDbClient = {
        query: vi.fn((text, params) => {
          if (typeof text === 'string' && text.includes('SELECT * FROM clients WHERE email = $1')) {
            return Promise.resolve({ rows: [] });
          }
          if (typeof text === 'string' && text.includes('INSERT INTO clients')) {
            clientInsertParams = params;
            return Promise.resolve({ rows: [{ id: 'C-EUR-1', name: 'Elena Vance', email: 'elena@example.com' }] });
          }
          if (typeof text === 'string' && text.includes('UPDATE packages SET slots_booked')) {
            return Promise.resolve({ rows: [{ slots_booked: 3 }] });
          }
          if (typeof text === 'string' && text.includes('INSERT INTO bookings')) {
            bookingInsertParams = params;
            return Promise.resolve({
              rows: [{
                id: params[0],
                client_name: params[1],
                client_id: params[2],
                package_name: params[3],
                package_id: params[4],
                amount: params[6],
                tax_amount: params[7],
                net_amount: params[8],
                departure_date: params[11],
                status: 'Pending',
                guests: params[14],
                adults: params[22],
                children: params[23],
              }]
            });
          }
          if (typeof text === 'string' && text.includes('SELECT logs FROM clients')) {
            return Promise.resolve({ rows: [{ logs: [] }] });
          }
          return Promise.resolve({ rows: [] });
        }),
        release: vi.fn(),
      };
      getClient.mockResolvedValueOnce(mockDbClient);

      const res = await request(app)
        .post('/api/bookings/inquiry')
        .send({
          name: 'Elena Vance',
          email: 'elena@example.com',
          phone: '+14155550123',
          packageId: 'pkg-eur',
          startDate: '2027-05-10',
          endDate: '2027-05-16',
          adults: 2,
          children: 1,
        });

      expect(res.status).toBe(201);
      expect(res.body.booking).toMatchObject({
        guests: 3,
        adults: 2,
        children: 1,
        currency: 'EUR',
        amount: 6000,
        taxAmount: 300,
        netAmount: 6300,
      });
      expect(res.body.booking).not.toHaveProperty('usdAmount');
      // Client insert persisted travel_destination, travel_date, adults, children
      expect(clientInsertParams[17]).toBe('Swiss Alps Escape');
      expect(clientInsertParams[18]).toBe('2027-05-10');
      expect(clientInsertParams[19]).toBe(2);
      expect(clientInsertParams[20]).toBe(1);

      // Booking insert persisted guests=3, adults=2, children=1
      expect(bookingInsertParams[14]).toBe(3);
      expect(bookingInsertParams[22]).toBe(2);
      expect(bookingInsertParams[23]).toBe(1);

      // Admin alert email formatted with € instead of ₹
      const alertCall = sendEmail.mock.calls.find(([arg]) => arg.subject?.includes('New Booking Inquiry'));
      expect(alertCall).toBeDefined();
      expect(alertCall[0].html).toContain('€6,300');
      expect(alertCall[0].text).toContain('€6,300');
      expect(alertCall[0].html).not.toContain('₹');
    });

    it('POST /api/bookings/inquiry formats alert email in USD ($) for USD package', async () => {
      query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes('FROM packages WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'pkg-usd',
              name: 'Kenya Safari',
              base_price: 2500,
              tax_rate: 0,
              currency: 'USD',
              duration: '5 Days',
              is_bespoke: false,
            }]
          });
        }
        if (typeof text === 'string' && text.includes("FROM settings WHERE key = 'agency_settings'")) {
          return Promise.resolve({ rows: [{ value: { group_discount_enabled: false, inrToUsdRate: 85 } }] });
        }
        return Promise.resolve({ rows: [] });
      });

      const mockDbClient = {
        query: vi.fn((text, params) => {
          if (typeof text === 'string' && text.includes('SELECT * FROM clients WHERE email = $1')) {
            return Promise.resolve({ rows: [{ id: 'C-USD-1', name: 'Sam Taylor', email: 'sam@example.com' }] });
          }
          if (typeof text === 'string' && text.includes('UPDATE packages SET slots_booked')) {
            return Promise.resolve({ rows: [{ slots_booked: 2 }] });
          }
          if (typeof text === 'string' && text.includes('INSERT INTO bookings')) {
            return Promise.resolve({
              rows: [{
                id: params[0],
                client_name: params[1],
                client_id: params[2],
                package_name: params[3],
                package_id: params[4],
                amount: params[6],
                tax_amount: params[7],
                net_amount: params[8],
                departure_date: params[11],
                status: 'Pending',
                guests: params[14],
                adults: params[22],
                children: params[23],
              }]
            });
          }
          if (typeof text === 'string' && text.includes('SELECT logs FROM clients')) {
            return Promise.resolve({ rows: [{ logs: [] }] });
          }
          return Promise.resolve({ rows: [] });
        }),
        release: vi.fn(),
      };
      getClient.mockResolvedValueOnce(mockDbClient);

      const res = await request(app)
        .post('/api/bookings/inquiry')
        .send({
          name: 'Sam Taylor',
          email: 'sam@example.com',
          phone: '+14155550123',
          packageId: 'pkg-usd',
          startDate: '2027-06-01',
          endDate: '2027-06-05',
          guests: 2,
        });

      expect(res.status).toBe(201);
      expect(res.body.booking).toMatchObject({ guests: 2, adults: 2, children: 0, netAmount: 5000 });
      const alertCall = sendEmail.mock.calls.find(([arg]) => arg.subject?.includes('Kenya Safari'));
      expect(alertCall).toBeDefined();
      expect(alertCall[0].html).toContain('$5,000');
      expect(alertCall[0].html).not.toContain('₹');
    });

    it('POST /api/enquiries/submit computes guests = adults + children and persists adults & children', async () => {
      let insertedParams = null;
      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('INSERT INTO enquiries')) {
          insertedParams = params;
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      const res = await request(app)
        .post('/api/enquiries/submit')
        .send({
          name: 'Riya Sharma',
          email: 'riya@example.com',
          phone: '+919876543210',
          destination: 'Bali Escape',
          travelDate: '2027-07-10',
          adults: 2,
          children: 3,
        });

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        guests: 5,
        adults: 2,
        children: 3,
      });
      expect(insertedParams[6]).toBe(5);
      expect(insertedParams[12]).toBe(2);
      expect(insertedParams[13]).toBe(3);
    });

    it('POST /api/enquiries/submit rejects adults=0 and children=0', async () => {
      const res = await request(app)
        .post('/api/enquiries/submit')
        .send({
          name: 'Riya Sharma',
          email: 'riya@example.com',
          phone: '+919876543210',
          destination: 'Bali Escape',
          travelDate: '2027-07-10',
          adults: 0,
          children: 0,
        });

      expect(res.status).toBe(400);
      expect(res.body.status).toBe('error');
    });

    it('POST /api/enquiries/:id/convert-to-booking persists adults, children, travel_destination, travel_date onto client and booking', async () => {
      const adminToken = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
      let updatedClientParams = null;
      let insertedBookingParams = null;

      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('SELECT * FROM enquiries WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'ENQ-FAM-1',
              name: 'Meera Kapoor',
              email: 'meera@example.com',
              phone: '+919876543210',
              destination: 'Masai Mara Safari',
              travel_date: '2027-08-15',
              guests: 4,
              adults: 2,
              children: 2,
              notes: 'Connecting tents',
              lead_source: 'Instagram',
              referral_name: null,
            }]
          });
        }
        if (typeof text === 'string' && text.includes('FROM clients WHERE LOWER(email)')) {
          return Promise.resolve({ rows: [{ id: 'CLI-MEERA', name: 'Meera Kapoor', email: 'meera@example.com' }] });
        }
        if (typeof text === 'string' && text.includes('UPDATE clients')) {
          updatedClientParams = params;
          return Promise.resolve({ rowCount: 1 });
        }
        if (typeof text === 'string' && text.includes('INSERT INTO bookings')) {
          insertedBookingParams = params;
          return Promise.resolve({
            rows: [{
              id: params[0],
              client_name: params[1],
              client_id: params[2],
              package_name: params[3],
              guests: params[14],
              adults: params[22],
              children: params[23],
            }]
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const res = await request(app)
        .post('/api/enquiries/ENQ-FAM-1/convert-to-booking')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'Confirmed' });

      expect(res.status).toBe(200);
      expect(updatedClientParams).toEqual([
        expect.any(String),
        'Masai Mara Safari',
        '2027-08-15',
        2,
        2,
        'CLI-MEERA',
      ]);
      expect(insertedBookingParams[14]).toBe(4);
      expect(insertedBookingParams[22]).toBe(2);
      expect(insertedBookingParams[23]).toBe(2);
    });
  });
});
