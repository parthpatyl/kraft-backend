import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../server.js';
import { query, getClient } from '../db/index.js';
import validateEnquiry from '../src/middlewares/enquiryValidation.js';
import { mapBookingToFrontend } from '../routes/bookings.js';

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

describe('Corporate Currency, Enquiry Validation & ChildAges Enhancements', () => {
  const secret = 'super-secret-test-jwt-key-32chars-long!';
  const adminToken = jwt.sign({ id: 1, role: 'admin' }, secret);

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = secret;
  });

  describe('1. Corporate Package Currency (routes/corporatePackages.js)', () => {
    it('GET /api/corporate-packages returns normalized currency defaulting to INR', async () => {
      query.mockResolvedValueOnce({
        rows: [
          { id: 1, destination: 'Singapore MICE', nights: '3N/4D', starting_price: 550, currency: 'usd', category: 'international', is_active: true, display_order: 1, itinerary: [] },
          { id: 2, destination: 'Goa Retreat', nights: '2N/3D', starting_price: 18000, currency: null, category: 'india', is_active: true, display_order: 2, itinerary: [] },
          { id: 3, destination: 'Swiss Summit', nights: '4N/5D', starting_price: 1200, currency: 'GBP', category: 'international', is_active: true, display_order: 3, itinerary: [] },
        ],
      });

      const res = await request(app).get('/api/corporate-packages');
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(3);
      expect(res.body[0].currency).toBe('USD');
      expect(res.body[1].currency).toBe('INR');
      expect(res.body[2].currency).toBe('INR');
    });

    it('POST /api/corporate-packages accepts valid currency (INR|USD|EUR) and defaults to INR', async () => {
      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('INSERT INTO corporate_packages')) {
          return Promise.resolve({
            rows: [{
              id: 10,
              destination: params[0],
              nights: params[1],
              starting_price: params[2],
              currency: params[3],
              category: params[4],
              image_url: params[5],
              description: params[6],
              highlights: params[7],
              itinerary: params[8],
              terms_and_conditions: params[9],
              is_active: true,
              display_order: 0,
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const resUsd = await request(app)
        .post('/api/corporate-packages')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ destination: 'Dubai Offsite', category: 'international', startingPrice: 900, currency: 'usd' });

      expect(resUsd.status).toBe(201);
      expect(resUsd.body.currency).toBe('USD');

      const resDefault = await request(app)
        .post('/api/corporate-packages')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ destination: 'Udaipur Summit', category: 'india', startingPrice: 25000 });

      expect(resDefault.status).toBe(201);
      expect(resDefault.body.currency).toBe('INR');
    });

    it('POST and PUT /api/corporate-packages reject invalid currency codes with 400', async () => {
      const postBad = await request(app)
        .post('/api/corporate-packages')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ destination: 'London Offsite', category: 'international', currency: 'GBP' });

      expect(postBad.status).toBe(400);
      expect(postBad.body.field).toBe('currency');

      const putBad = await request(app)
        .put('/api/corporate-packages/1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ currency: 'JPY' });

      expect(putBad.status).toBe(400);
      expect(putBad.body.field).toBe('currency');
    });

    it('PUT /api/corporate-packages/:id saves normalized currency and preserves existing when omitted', async () => {
      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('SELECT * FROM corporate_packages WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 5,
              destination: 'Paris MICE',
              nights: '4N/5D',
              starting_price: 1400,
              currency: 'EUR',
              category: 'international',
              image_url: '',
              description: '',
              highlights: [],
              itinerary: [],
              is_active: true,
              display_order: 1,
              terms_and_conditions: '',
            }],
          });
        }
        if (typeof text === 'string' && text.includes('UPDATE corporate_packages SET')) {
          return Promise.resolve({
            rows: [{
              id: 5,
              destination: params[0],
              nights: params[1],
              starting_price: params[2],
              currency: params[3],
              category: params[4],
              image_url: params[5],
              description: params[6],
              highlights: params[7],
              itinerary: params[8],
              is_active: params[9],
              display_order: params[10],
              terms_and_conditions: params[11],
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const resPreserve = await request(app)
        .put('/api/corporate-packages/5')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ nights: '5N/6D' });

      expect(resPreserve.status).toBe(200);
      expect(resPreserve.body.currency).toBe('EUR');

      const resUpdate = await request(app)
        .put('/api/corporate-packages/5')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ currency: 'usd' });

      expect(resUpdate.status).toBe(200);
      expect(resUpdate.body.currency).toBe('USD');
    });
  });

  describe('2. Enquiry Validation Middleware (enquiryValidation.js)', () => {
    it('normalizes formatted phone numbers before E.164 regex check', () => {
      const req = {
        body: {
          name: 'Aarav Mehta',
          email: 'aarav@example.com',
          phone: '+91 (987) 654-3210',
          destination: 'Kerala Backwaters',
          travelDate: '2027-08-15',
          adults: 2,
          children: 1,
          childAges: [6],
          preferences: { accommodations: '5-Star Luxury' },
        },
      };
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();

      validateEnquiry(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.validatedBody.phone).toBe('+919876543210');
      expect(req.validatedBody.preferences.accommodations).toBe('5-Star Luxury');
      expect(req.validatedBody.childAges).toEqual([6]);
    });

    it('rejects out-of-range childAges (< 0 or > 17)', () => {
      const req = {
        body: {
          name: 'Aarav Mehta',
          email: 'aarav@example.com',
          phone: '+91 9876543210',
          destination: 'Kerala Backwaters',
          travelDate: '2027-08-15',
          adults: 2,
          children: 1,
          childAges: [18],
        },
      };
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();

      validateEnquiry(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('3. Enquiry Controller childAges & Full Response (enquiryController.js)', () => {
    it('POST /api/enquiries/submit stores childAges in preferences and returns full enquiry object', async () => {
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
          name: 'Neha Kulkarni',
          email: 'neha@example.com',
          phone: '+91 9876543210',
          destination: 'Swiss Alps',
          travelDate: '2027-09-10',
          adults: 2,
          children: 2,
          childAges: [0, 9],
          notes: 'Family chalet preferred',
          preferences: { accommodations: '5-Star Luxury' },
          leadSource: 'Admin Manual Entry',
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toMatchObject({
        id: res.body.data.enquiryId,
        enquiryId: expect.stringMatching(/^ENQ-/),
        name: 'Neha Kulkarni',
        email: 'neha@example.com',
        phone: '+919876543210',
        destination: 'Swiss Alps',
        guests: 4,
        adults: 2,
        children: 2,
        childAges: [0, 9],
        notes: 'Family chalet preferred',
        preferences: { accommodations: '5-Star Luxury', childAges: [0, 9] },
        status: 'logged',
        leadSource: 'Admin Manual Entry',
        referralName: null,
      });
      expect(res.body.data.submittedAt).toBeDefined();
      expect(JSON.parse(insertedParams[8])).toEqual({
        accommodations: '5-Star Luxury',
        childAges: [0, 9],
      });
    });

    it('GET /api/enquiries and GET /api/enquiries/:id return childAges from preferences', async () => {
      const mockRow = {
        id: 'ENQ-CHILD-1',
        name: 'Priya Nair',
        email: 'priya@example.com',
        phone: '+919876543210',
        destination: 'Bali Retreat',
        travel_date: '2027-10-12',
        guests: 4,
        adults: 2,
        children: 2,
        notes: 'Pool villa',
        preferences: { accommodations: '5-Star Luxury', childAges: [4, 11] },
        status: 'logged',
        lead_source: 'Website',
        referral_name: null,
        submitted_at: '2027-01-10T10:00:00.000Z',
      };

      query.mockResolvedValueOnce({ rows: [mockRow] });
      const listRes = await request(app)
        .get('/api/enquiries')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(listRes.status).toBe(200);
      expect(listRes.body.data[0].childAges).toEqual([4, 11]);

      query.mockResolvedValueOnce({ rows: [mockRow] });
      const singleRes = await request(app)
        .get('/api/enquiries/ENQ-CHILD-1')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(singleRes.status).toBe(200);
      expect(singleRes.body.data.childAges).toEqual([4, 11]);
    });
  });

  describe('4. Customer Booking Inquiry childAges & Awaited Enquiries Sync (POST /api/bookings/inquiry)', () => {
    it('rejects invalid childAges with 400', async () => {
      const res = await request(app)
        .post('/api/bookings/inquiry')
        .send({
          name: 'Rohan Desai',
          email: 'rohan@example.com',
          phone: '+919876543210',
          packageId: 'custom-bali',
          startDate: '2027-08-01',
          endDate: '2027-08-06',
          adults: 2,
          children: 1,
          childAges: [19],
        });

      expect(res.status).toBe(400);
      expect(res.body.field).toBe('childAges');
    });

    it('awaits INSERT INTO enquiries with preferences.childAges, lead_source, and referral_name before 201', async () => {
      let enquiriesInsertParams = null;
      let enquiriesInsertResolved = false;

      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes("FROM settings WHERE key = 'agency_settings'")) {
          return Promise.resolve({ rows: [{ value: {} }] });
        }
        if (typeof text === 'string' && text.includes('INSERT INTO enquiries')) {
          enquiriesInsertParams = params;
          return new Promise((resolve) => {
            setTimeout(() => {
              enquiriesInsertResolved = true;
              resolve({ rows: [] });
            }, 15);
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const mockDbClient = {
        query: vi.fn().mockImplementation((text, params) => {
          if (text.includes('BEGIN') || text.includes('COMMIT')) return Promise.resolve();
          if (text.includes('SELECT * FROM clients')) return Promise.resolve({ rows: [{ id: 'CLI-1', name: 'Rohan Desai' }] });
          if (text.includes('INSERT INTO bookings')) {
            return Promise.resolve({
              rows: [{
                id: params[0],
                client_name: params[1],
                client_id: params[2],
                package_name: params[3],
                guests: params[14],
                adults: params[22],
                children: params[23],
                child_ages: JSON.parse(params[24]),
                status: 'Pending',
              }],
            });
          }
          if (text.includes('SELECT logs FROM clients')) return Promise.resolve({ rows: [{ logs: [] }] });
          return Promise.resolve({ rows: [] });
        }),
        release: vi.fn(),
      };
      getClient.mockResolvedValueOnce(mockDbClient);

      const res = await request(app)
        .post('/api/bookings/inquiry')
        .send({
          name: 'Rohan Desai',
          email: 'rohan@example.com',
          phone: '+919876543210',
          packageId: 'custom-bali',
          startDate: '2027-08-01',
          endDate: '2027-08-06',
          adults: 2,
          children: 2,
          childAges: [3, 12],
          leadSource: 'Instagram',
          referralName: 'Ananya',
          notes: 'Vegetarian meals',
        });

      expect(res.status).toBe(201);
      expect(enquiriesInsertResolved).toBe(true);
      expect(enquiriesInsertParams).not.toBeNull();
      expect(JSON.parse(enquiriesInsertParams[8])).toEqual({ childAges: [3, 12] });
      expect(enquiriesInsertParams[9]).toBe('Instagram');
      expect(enquiriesInsertParams[10]).toBe('Ananya');
      expect(res.body.booking.childAges).toEqual([3, 12]);
    });

    it('persists childAges to bookings.child_ages, clients.preferences.childAges, and enquiries.preferences.childAges on POST /api/bookings/inquiry', async () => {
      let clientInsertPrefs = null;
      let bookingInsertParams = null;

      query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes("FROM settings WHERE key = 'agency_settings'")) {
          return Promise.resolve({ rows: [{ value: {} }] });
        }
        return Promise.resolve({ rows: [] });
      });

      const mockDbClient = {
        query: vi.fn().mockImplementation((text, params) => {
          if (text.includes('BEGIN') || text.includes('COMMIT')) return Promise.resolve();
          if (text.includes('SELECT * FROM clients')) return Promise.resolve({ rows: [] });
          if (text.includes('INSERT INTO clients')) {
            clientInsertPrefs = JSON.parse(params[9]);
            return Promise.resolve({ rows: [{ id: 'CLI-NEW-CHILD', name: 'Meera Nair' }] });
          }
          if (text.includes('INSERT INTO bookings')) {
            bookingInsertParams = params;
            return Promise.resolve({
              rows: [{
                id: params[0],
                client_name: params[1],
                client_id: params[2],
                package_name: params[3],
                guests: params[14],
                adults: params[22],
                children: params[23],
                child_ages: JSON.parse(params[24]),
                status: 'Pending',
              }],
            });
          }
          if (text.includes('SELECT logs FROM clients')) return Promise.resolve({ rows: [{ logs: [] }] });
          return Promise.resolve({ rows: [] });
        }),
        release: vi.fn(),
      };
      getClient.mockResolvedValueOnce(mockDbClient);

      const res = await request(app)
        .post('/api/bookings/inquiry')
        .send({
          name: 'Meera Nair',
          email: 'meera.child@example.com',
          phone: '+919876543210',
          packageId: 'custom-kerala',
          startDate: '2027-09-01',
          endDate: '2027-09-06',
          adults: 2,
          children: 2,
          childAges: [5, 11, 14], // trimmed to 2 children
        });

      expect(res.status).toBe(201);
      expect(clientInsertPrefs.childAges).toEqual([5, 11]);
      expect(JSON.parse(bookingInsertParams[24])).toEqual([5, 11]);
      expect(res.body.booking.childAges).toEqual([5, 11]);
    });
  });

  describe('5. Bookings & Clients childAges CRUD + convertToBooking propagation', () => {
    it('POST & PUT /api/bookings validate, trim, and clear childAges', async () => {
      const badPost = await request(app)
        .post('/api/bookings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          client: 'Jane Doe',
          package: 'Swiss Alps',
          adults: 2,
          children: 1,
          childAges: [20],
        });
      expect(badPost.status).toBe(400);
      expect(badPost.body.field).toBe('childAges');

      query.mockImplementation((text) => {
        if (typeof text === 'string' && text.includes('SELECT id FROM clients')) {
          return Promise.resolve({ rows: [{ id: 'CLI-1' }] });
        }
        if (typeof text === 'string' && text.includes('SELECT id, name, base_price')) {
          return Promise.resolve({ rows: [{ id: 'PKG-1', name: 'Swiss Alps', base_price: 50000, currency: 'INR' }] });
        }
        if (typeof text === 'string' && text.includes("FROM settings WHERE key = 'agency_settings'")) {
          return Promise.resolve({ rows: [{ value: {} }] });
        }
        if (typeof text === 'string' && text.includes('SELECT * FROM bookings WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'BK-CHILD-1',
              client_name: 'Jane Doe',
              client_id: 'CLI-1',
              package_name: 'Swiss Alps',
              package_id: 'PKG-1',
              amount: 150000,
              tax_amount: 7500,
              net_amount: 157500,
              guests: 3,
              adults: 2,
              children: 1,
              child_ages: [7],
              status: 'Pending',
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      let postChildAgesParam = null;
      let putChildAgesParam = null;
      const mockDbClient = {
        query: vi.fn().mockImplementation((text, params) => {
          if (text.includes('BEGIN') || text.includes('COMMIT')) return Promise.resolve();
          if (text.includes('UPDATE packages SET slots_booked')) return Promise.resolve({ rows: [{ slots_booked: 3 }] });
          if (text.includes('INSERT INTO bookings')) {
            postChildAgesParam = JSON.parse(params[24]);
            return Promise.resolve({
              rows: [{
                id: params[0],
                client_name: params[1],
                client_id: params[2],
                package_name: params[3],
                package_id: params[4],
                amount: params[6],
                guests: params[12],
                adults: params[22],
                children: params[23],
                child_ages: postChildAgesParam,
                status: 'Pending',
              }],
            });
          }
          if (text.includes('UPDATE bookings SET')) {
            putChildAgesParam = JSON.parse(params[25]);
            return Promise.resolve({
              rows: [{
                id: 'BK-CHILD-1',
                client_name: 'Jane Doe',
                client_id: 'CLI-1',
                package_name: 'Swiss Alps',
                package_id: 'PKG-1',
                guests: params[12],
                adults: params[23],
                children: params[24],
                child_ages: putChildAgesParam,
                status: 'Pending',
              }],
            });
          }
          if (text.includes('SELECT logs FROM clients')) return Promise.resolve({ rows: [{ logs: [] }] });
          if (text.includes('SELECT status FROM clients')) return Promise.resolve({ rows: [{ status: 'Active' }] });
          return Promise.resolve({ rows: [] });
        }),
        release: vi.fn(),
      };
      getClient.mockResolvedValue(mockDbClient);

      const postRes = await request(app)
        .post('/api/bookings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          client: 'Jane Doe',
          package: 'Swiss Alps',
          date: '2027-10-01',
          adults: 2,
          children: 1,
          childAges: [7, 9],
        });

      expect(postRes.status).toBe(201);
      expect(postChildAgesParam).toEqual([7]);
      expect(postRes.body.childAges).toEqual([7]);

      const putRes = await request(app)
        .put('/api/bookings/BK-CHILD-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          adults: 2,
          children: 0,
          childAges: [7],
        });

      expect(putRes.status).toBe(200);
      expect(putChildAgesParam).toEqual([]);
      expect(putRes.body.childAges).toEqual([]);
    });

    it('POST & PUT /api/clients merge childAges into preferences and clear when children=0', async () => {
      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('INSERT INTO clients')) {
          return Promise.resolve({
            rows: [{
              id: params[0],
              name: params[1],
              email: params[2],
              phone: params[3],
              status: params[4],
              tier: params[5],
              historical_ltv: params[6],
              historical_bookings_count: params[7],
              preferences: JSON.parse(params[9]),
              adults: params[19],
              children: params[20],
              logs: [],
            }],
          });
        }
        if (typeof text === 'string' && text.includes('SELECT * FROM clients WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'CLI-C1',
              name: 'Kiran Rao',
              email: 'kiran@example.com',
              phone: '+919876543210',
              status: 'Active',
              tier: 'Silver',
              historical_ltv: 0,
              historical_bookings_count: 0,
              preferences: { airline: 'Standard Carrier', childAges: [4, 9] },
              adults: 2,
              children: 2,
              logs: [],
            }],
          });
        }
        if (typeof text === 'string' && text.includes('UPDATE clients SET')) {
          return Promise.resolve({
            rows: [{
              id: 'CLI-C1',
              name: params[0],
              email: params[1],
              phone: params[2],
              preferences: JSON.parse(params[8]),
              adults: params[18],
              children: params[19],
              logs: [],
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const postRes = await request(app)
        .post('/api/clients')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Kiran Rao',
          email: 'kiran@example.com',
          phone: '+919876543210',
          adults: 2,
          children: 2,
          childAges: [4, 9],
        });

      expect(postRes.status).toBe(201);
      expect(postRes.body.childAges).toEqual([4, 9]);
      expect(postRes.body.preferences.childAges).toEqual([4, 9]);

      const putClearRes = await request(app)
        .put('/api/clients/CLI-C1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          adults: 2,
          children: 0,
        });

      expect(putClearRes.status).toBe(200);
      expect(putClearRes.body.childAges).toEqual([]);
      expect(putClearRes.body.preferences.childAges).toEqual([]);
    });

    it('POST /api/enquiries/:id/convert-to-booking carries preferences.childAges into clients.preferences and bookings.child_ages', async () => {
      let updatedClientPrefs = null;
      let insertedBookingChildAges = null;

      query.mockImplementation((text, params) => {
        if (typeof text === 'string' && text.includes('SELECT * FROM enquiries WHERE id = $1')) {
          return Promise.resolve({
            rows: [{
              id: 'ENQ-CAGE-1',
              name: 'Sonia Verma',
              email: 'sonia@example.com',
              phone: '+919876543210',
              destination: 'Singapore Family',
              travel_date: '2027-11-10',
              guests: 4,
              adults: 2,
              children: 2,
              preferences: { accommodations: '5-Star Luxury', childAges: [2, 8] },
              notes: 'Theme park passes',
              lead_source: 'Website',
              referral_name: null,
            }],
          });
        }
        if (typeof text === 'string' && text.includes('FROM clients WHERE LOWER(email)')) {
          return Promise.resolve({
            rows: [{
              id: 'CLI-SONIA',
              name: 'Sonia Verma',
              email: 'sonia@example.com',
              preferences: { seat: 'Window' },
            }],
          });
        }
        if (typeof text === 'string' && text.includes('UPDATE clients')) {
          updatedClientPrefs = JSON.parse(params[6]);
          return Promise.resolve({ rowCount: 1 });
        }
        if (typeof text === 'string' && text.includes('INSERT INTO bookings')) {
          insertedBookingChildAges = JSON.parse(params[24]);
          return Promise.resolve({
            rows: [{
              id: params[0],
              client_name: params[1],
              client_id: params[2],
              package_name: params[3],
              guests: params[14],
              adults: params[22],
              children: params[23],
              child_ages: insertedBookingChildAges,
            }],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const res = await request(app)
        .post('/api/enquiries/ENQ-CAGE-1/convert-to-booking')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'Confirmed' });

      expect(res.status).toBe(200);
      expect(updatedClientPrefs).toEqual({ seat: 'Window', childAges: [2, 8] });
      expect(insertedBookingChildAges).toEqual([2, 8]);
    });
  });

  describe('6. Legacy Guest Count Safeguard (guests > 1 with adults=1, children=0)', () => {
    it('listEnquiries and getEnquiryById resolve adults = guests for migrated legacy rows', async () => {
      const legacyRow = {
        id: 'ENQ-LEGACY-2',
        name: 'Vikram Singh',
        email: 'vikram@example.com',
        phone: '+919876543210',
        destination: 'Ladakh Expedition',
        travel_date: '2027-07-01',
        guests: 2,
        adults: 1,
        children: 0,
        notes: 'Legacy row',
        preferences: null,
        status: 'logged',
        lead_source: null,
        referral_name: null,
        submitted_at: '2026-06-01T10:00:00.000Z',
      };

      query.mockResolvedValueOnce({ rows: [legacyRow] });
      const listRes = await request(app)
        .get('/api/enquiries')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data[0]).toMatchObject({ guests: 2, adults: 2, children: 0 });

      query.mockResolvedValueOnce({ rows: [legacyRow] });
      const singleRes = await request(app)
        .get('/api/enquiries/ENQ-LEGACY-2')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(singleRes.status).toBe(200);
      expect(singleRes.body.data).toMatchObject({ guests: 2, adults: 2, children: 0 });
    });

    it('mapBookingToFrontend resolves adults = guests for legacy bookings without overriding explicit splits', () => {
      const legacyMapped = mapBookingToFrontend({
        id: 'BK-LEG-1',
        client_name: 'Legacy Client',
        package_name: 'Goa',
        guests: 3,
        adults: 1,
        children: 0,
        amount: 30000,
        status: 'Confirmed',
      });
      expect(legacyMapped).toMatchObject({ guests: 3, adults: 3, children: 0 });

      const explicitChildMapped = mapBookingToFrontend({
        id: 'BK-EXP-1',
        client_name: 'Family Client',
        package_name: 'Goa',
        guests: 3,
        adults: 1,
        children: 2,
        amount: 30000,
        status: 'Confirmed',
      });
      expect(explicitChildMapped).toMatchObject({ guests: 3, adults: 1, children: 2 });
    });
  });
});
