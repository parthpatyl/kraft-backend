import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../server.js';
import { query } from '../db/index.js';
import { sendEmail } from '../src/services/emailService.js';
import { getAdminBaseUrl, renderAuthEmail } from '../src/utils/authEmails.js';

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

describe('Security Hardening Test Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('HTTP Security Headers', () => {
    it('sets standard defensive HTTP security headers on responses', async () => {
      const res = await request(app).get('/api/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['x-xss-protection']).toBe('1; mode=block');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    });
  });

  describe('CORS Whitelist Policy', () => {
    it('allows whitelisted origins (customer site)', async () => {
      const res = await request(app)
        .get('/api/health')
        .set('Origin', 'http://localhost:5173');
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    });

    it('allows whitelisted origins (admin dashboard)', async () => {
      const res = await request(app)
        .get('/api/health')
        .set('Origin', 'http://localhost:5174');
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5174');
    });

    it('allows production Vercel admin dashboard and previews', async () => {
      const res1 = await request(app)
        .get('/api/health')
        .set('Origin', 'https://travel-agency-dash.vercel.app');
      expect(res1.headers['access-control-allow-origin']).toBe('https://travel-agency-dash.vercel.app');

      const res2 = await request(app)
        .get('/api/health')
        .set('Origin', 'https://travel-customer-panel.vercel.app');
      expect(res2.headers['access-control-allow-origin']).toBe('https://travel-customer-panel.vercel.app');
    }, 15000);

    it('blocks untrusted third-party origins including arbitrary vercel.app subdomains', async () => {
      const res = await request(app)
        .get('/api/health')
        .set('Origin', 'https://malicious-site.com');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();

      const resVercel = await request(app)
        .get('/api/health')
        .set('Origin', 'https://evil-attacker.vercel.app');
      expect(resVercel.headers['access-control-allow-origin']).toBeUndefined();

      const resPreview = await request(app)
        .get('/api/health')
        .set('Origin', 'https://travel-agency-dash-git-main.vercel.app');
      expect(resPreview.headers['access-control-allow-origin']).toBe('https://travel-agency-dash-git-main.vercel.app');
    });
  });

  describe('Open Redirect Mitigation', () => {
    it('sanitizes input parameters in redirect endpoints', async () => {
      const res = await request(app)
        .get('/enquiry/test-123_abc')
        .expect(302);
      expect(res.headers.location).toContain('/enquiry/test-123_abc');
    });

    it('strips dangerous path traversal or URL injection characters in redirect parameter', async () => {
      const res = await request(app)
        .get('/enquiry/%2F%2Fevil.com%2Fpayload')
        .expect(302);
      expect(res.headers.location).not.toContain('//evil.com');
      expect(res.headers.location).toContain('evilcompayload');
    });
  });

  describe('Security Regression Guards', () => {
    const secret = 'super-secret-test-jwt-key-32chars-long!';
    beforeEach(() => {
      process.env.JWT_SECRET = secret;
    });

    it('requires authentication & permission on speciality-categories writes', async () => {
      const res1 = await request(app).post('/api/speciality-categories').send({ name: 'Hacked', keyword: 'hack' });
      expect(res1.status).toBe(401);

      const salesToken = jwt.sign({ id: 2, role: 'sales' }, secret);
      const res2 = await request(app)
        .put('/api/speciality-categories/cat-1')
        .set('Authorization', `Bearer ${salesToken}`)
        .send({ name: 'Nope' });
      expect(res2.status).toBe(403);

      const res3 = await request(app).delete('/api/speciality-categories/cat-1');
      expect(res3.status).toBe(401);
    });

    it('rejects unverified email changes on POST /api/auth/update-profile', async () => {
      const token = jwt.sign({ id: 2, email: 'staff@kraft.com', role: 'sales' }, secret);
      const res = await request(app)
        .post('/api/auth/update-profile')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Staff', email: 'attacker@evil.com' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/verified email change/i);
    });

    it('enforces session revocation and account suspension inside requirePermission', async () => {
      const sessionToken = jwt.sign({ id: 5, role: 'admin', sid: 'revoked-sid-1' }, secret);
      query.mockResolvedValueOnce({
        rows: [{
          session_id: 'revoked-sid-1',
          revoked_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60000).toISOString(),
          id: 5,
          role: 'admin',
          is_active: true,
          status: 'active',
        }]
      });
      const resRevoked = await request(app)
        .get('/api/clients')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(resRevoked.status).toBe(401);

      query.mockResolvedValueOnce({
        rows: [{
          session_id: 'susp-sid-1',
          revoked_at: null,
          expires_at: new Date(Date.now() + 60000).toISOString(),
          id: 5,
          role: 'admin',
          is_active: false,
          status: 'suspended',
        }]
      });
      const resSuspended = await request(app)
        .get('/api/clients')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(resSuspended.status).toBe(403);
    });

    it('ignores untrusted Origin headers in getAdminBaseUrl and escapes HTML in renderAuthEmail', () => {
      const poisonedUrl = getAdminBaseUrl({ headers: { origin: 'https://evil-attacker.vercel.app' } });
      expect(poisonedUrl).not.toContain('evil-attacker.vercel.app');

      const html = renderAuthEmail({
        badge: '<script>alert(1)</script>',
        title: '<b>Title</b>',
        intro: 'Hello <img src=x onerror=alert(1)>',
        details: [{ label: 'Notes', value: '<script>evil()</script>' }],
        ctaLabel: 'Open',
        ctaUrl: 'javascript:alert(1)',
      });
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('javascript:alert(1)');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    });

    it('routes operations custom-priced POST /api/bookings through approval workflow (202)', async () => {
      const opsToken = jwt.sign({ id: 7, role: 'operations' }, secret);
      query
        .mockResolvedValueOnce({ rows: [{ id: 'C-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'PKG-1', name: 'Goa', base_price: 10000, currency: 'INR' }] })
        .mockResolvedValueOnce({ rows: [] }) // INSERT approvals
        .mockResolvedValueOnce({ rows: [{ id: 1, email: 'admin@kraft.com', name: 'Admin' }] }) // admin users
        .mockResolvedValueOnce({ rows: [] }); // notifyAll DB insert

      const res = await request(app)
        .post('/api/bookings')
        .set('Authorization', `Bearer ${opsToken}`)
        .send({ client: 'John', package: 'Goa', amount: 1, guests: 2 });

      expect(res.status).toBe(202);
      expect(res.body.approvalPending).toBe(true);
    });

    it('validates enquiry ID format and hides internal attribution unauthenticated on GET /api/enquiries/:id', async () => {
      const badRes = await request(app).get('/api/enquiries/invalid$id');
      expect(badRes.status).toBe(400);

      query.mockResolvedValueOnce({
        rows: [{
          id: 'ENQ-12345',
          name: 'Alice Wonder',
          email: 'alice@example.com',
          phone: '+919876543210',
          destination: 'Kashmir',
          guests: 2,
          notes: 'Secret note',
          status: 'logged',
          lead_source: 'Internal Referral',
          referral_name: 'VIP Partner',
          submitted_at: '2026-10-01T00:00:00.000Z',
        }]
      });
      const okRes = await request(app).get('/api/enquiries/ENQ-12345');
      expect(okRes.status).toBe(200);
      expect(okRes.body.data.leadSource).toBeNull();
      expect(okRes.body.data.referralName).toBeNull();
      expect(okRes.body.data.notes).toBe('[Content hidden for security]');
    });

    it('scopes POST /api/notifications to caller user_id and rejects unsafe link schemes', async () => {
      const staffToken = jwt.sign({ id: 9, role: 'sales' }, secret);
      const badLinkRes = await request(app)
        .post('/api/notifications')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ message: 'Test', link: 'javascript:alert(1)' });
      expect(badLinkRes.status).toBe(400);

      query.mockResolvedValueOnce({ rows: [{ id: 1, message: 'OK', user_id: 9, link_url: 'tab:bookings', link_type: 'tab' }] });
      const okRes = await request(app)
        .post('/api/notifications')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ message: 'OK', link: 'tab:bookings' });
      expect(okRes.status).toBe(201);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('user_id'), expect.arrayContaining([9]));
    });

    it('POST /api/corporate-leads succeeds without ReferenceError TDZ crash', async () => {
      query
        .mockResolvedValueOnce({ rows: [{ starting_price: 25000 }] })
        .mockResolvedValueOnce({ rows: [{ id: 1, company_name: 'Acme Corp', group_size: 20, per_person_rate: 25000 }] });

      const res = await request(app)
        .post('/api/corporate-leads')
        .send({
          name: 'Priya Nair',
          mobile: '+919820012345',
          workEmail: 'priya@acme.com',
          companyName: 'Acme Corp',
          message: 'Estimated Group Size: 20\nSelected Destination/Package: Bali',
        });

      expect(res.status).toBe(201);
      expect(res.body.lead.company_name).toBe('Acme Corp');
    });
  });
});
