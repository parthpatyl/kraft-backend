import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import app from '../server.js';
import { query } from '../db/index.js';
import { hashToken, __resetGoogleJwksCacheForTests } from '../src/utils/authSession.js';
import { sanitizeBaseUrl } from '../src/utils/authEmails.js';

vi.mock('../db/index.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  default: { query: vi.fn() },
}));

vi.mock('../src/services/emailService.js', () => ({
  sendEmail: vi.fn().mockResolvedValue({ messageId: 'mock-id' }),
  verifyConnection: vi.fn().mockResolvedValue(true),
  createTransporter: vi.fn(),
}));

describe('Auth API Routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'super-secret-test-jwt-key-32chars-long!';
  });

  describe('POST /api/auth/login', () => {
    it('returns 400 if email or password missing', async () => {
      const res = await request(app).post('/api/auth/login').send({});
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error', 'Email and password are required');
    });

    it('returns 401 for non-existent email', async () => {
      query.mockResolvedValueOnce({ rows: [] });
      const res = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'password123' });
      expect(res.status).toBe(401);
      expect(res.body).toHaveProperty('error', 'Invalid email or password');
    });

    it('returns token and user payload for valid credentials', async () => {
      const hash = await bcrypt.hash('secret123', 10);
      query.mockResolvedValueOnce({
        rows: [{ id: 1, name: 'Admin User', email: 'admin@kraft.com', password_hash: hash, role: 'admin' }]
      });
      query.mockResolvedValueOnce({ rows: [] }); // UPDATE last_active_at

      const res = await request(app).post('/api/auth/login').send({ email: 'admin@kraft.com', password: 'secret123' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body.user).toEqual({ id: 1, name: 'Admin User', email: 'admin@kraft.com', role: 'admin' });
    });
  });

  describe('GET /api/auth/me', () => {
    it('returns 401 when no token provided', async () => {
      const res = await request(app).get('/api/auth/me');
      expect(res.status).toBe(401);
    });

    it('returns authenticated user details when valid token provided', async () => {
      const token = jwt.sign({ id: 1, name: 'Admin', role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.user).toHaveProperty('name', 'Admin');
    });
  });

  describe('POST /api/auth/change-password', () => {
    it('returns 401 when no token is provided', async () => {
      const res = await request(app)
        .post('/api/auth/change-password')
        .send({ currentPassword: 'OldPassword1', newPassword: 'NewPassword2' });
      expect(res.status).toBe(401);
    });

    it('rejects short or non-alphanumeric passwords', async () => {
      const token = jwt.sign({ id: 1, name: 'Admin', role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: 'OldPassword1', newPassword: 'short' });
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty('error');
    });

    it('successfully changes password when current password matches', async () => {
      const oldHash = await bcrypt.hash('OldPassword1', 10);
      query.mockResolvedValueOnce({
        rows: [{ id: 1, name: 'Admin', email: 'admin@kraft.com', password_hash: oldHash, role: 'admin' }]
      });
      query.mockResolvedValueOnce({ rows: [] }); // UPDATE

      const token = jwt.sign({ id: 1, name: 'Admin', role: 'admin' }, process.env.JWT_SECRET);
      const res = await request(app)
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: 'OldPassword1', newPassword: 'NewPassword2' });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('message', 'Password changed successfully');
    });
  });

  describe('Portal Mode & Account Lifecycle Guards', () => {
    it('rejects non-admin employee on Admin Access portal tab with PORTAL_ROLE_MISMATCH', async () => {
      const hash = await bcrypt.hash('secret123', 10);
      query.mockResolvedValueOnce({
        rows: [{ id: 2, name: 'Sales Staff', email: 'sales@kraft.com', password_hash: hash, role: 'sales', is_active: true, status: 'active' }]
      });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'sales@kraft.com', password: 'secret123', portalMode: 'admin' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PORTAL_ROLE_MISMATCH');
      expect(res.body.suggestedPortal).toBe('employee');
    });

    it('blocks suspended accounts from logging in', async () => {
      const hash = await bcrypt.hash('secret123', 10);
      query.mockResolvedValueOnce({
        rows: [{ id: 3, name: 'Suspended Staff', email: 'old@kraft.com', password_hash: hash, role: 'operations', is_active: false, status: 'suspended' }]
      });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'old@kraft.com', password: 'secret123', portalMode: 'employee' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
    });

    it('blocks invited accounts without password from password login', async () => {
      query.mockResolvedValueOnce({
        rows: [{ id: 4, name: 'New Hire', email: 'hire@kraft.com', password_hash: null, role: 'sales', is_active: true, status: 'invited' }]
      });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'hire@kraft.com', password: 'secret123', portalMode: 'employee' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('INVITE_PENDING');
    });
  });

  describe('Session-backed JWT & Refresh Rotation', () => {
    it('rejects session-backed JWT when session is revoked in DB', async () => {
      const token = jwt.sign({ id: 1, name: 'Admin', role: 'admin', sid: 'sess-revoked' }, process.env.JWT_SECRET);
      query.mockResolvedValueOnce({
        rows: [{ session_id: 'sess-revoked', revoked_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60000).toISOString(), id: 1, is_active: true, status: 'active' }]
      });

      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(401);
    });

    it('rotates refresh token on POST /api/auth/refresh', async () => {
      query
        .mockResolvedValueOnce({
          rows: [{
            session_id: 'sess-1',
            revoked_at: null,
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            portal_mode: 'employee',
            id: 2,
            name: 'Ops User',
            email: 'ops@kraft.com',
            role: 'operations',
            is_active: true,
            status: 'active',
          }]
        })
        .mockResolvedValueOnce({ rows: [] }) // UPDATE user_sessions
        .mockResolvedValueOnce({ rows: [] }); // UPDATE users

      const res = await request(app).post('/api/auth/refresh').send({ refreshToken: 'raw-refresh-token' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body).toHaveProperty('refreshToken');
      expect(res.body.refreshToken).not.toBe('raw-refresh-token');
      expect(res.body.user.role).toBe('operations');
    });
  });

  describe('Email OTP, Invite Onboarding, Password Reset & Google SSO', () => {
    it('rejects wrong OTP code and increments attempts', async () => {
      query
        .mockResolvedValueOnce({ rows: [{ id: 5, email: 'emp@kraft.com', role: 'sales', is_active: true, status: 'active' }] })
        .mockResolvedValueOnce({
          rows: [{ id: 10, token_hash: hashToken('654321'), attempts: 0, max_attempts: 5, expires_at: new Date(Date.now() + 60000).toISOString() }]
        })
        .mockResolvedValueOnce({ rows: [] }); // UPDATE attempts

      const res = await request(app).post('/api/auth/otp/verify').send({ email: 'emp@kraft.com', code: '000000', portalMode: 'employee' });
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/Invalid sign-in code/i);
    });

    it('verifies valid OTP and issues session tokens', async () => {
      query
        .mockResolvedValueOnce({ rows: [{ id: 5, name: 'Emp', email: 'emp@kraft.com', role: 'sales', is_active: true, status: 'active' }] })
        .mockResolvedValueOnce({
          rows: [{ id: 10, token_hash: hashToken('654321'), attempts: 0, max_attempts: 5, expires_at: new Date(Date.now() + 60000).toISOString() }]
        })
        .mockResolvedValueOnce({ rows: [] }) // mark used
        .mockResolvedValueOnce({ rows: [] }) // activate user
        .mockResolvedValueOnce({ rows: [{ id: 'sess-otp', expires_at: new Date(Date.now() + 86400000).toISOString() }] }); // insert session

      const res = await request(app).post('/api/auth/otp/verify').send({ email: 'emp@kraft.com', code: '654321', portalMode: 'employee' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('token');
      expect(res.body).toHaveProperty('refreshToken');
    });

    it('accepts staff invite by setting password and creating session', async () => {
      query
        .mockResolvedValueOnce({
          rows: [{ token_id: 9, user_id: 6, id: 6, name: 'New Ops', email: 'newops@kraft.com', role: 'operations', is_active: true, status: 'invited', google_sub: null }]
        })
        .mockResolvedValueOnce({ rows: [] }) // update user
        .mockResolvedValueOnce({ rows: [] }) // mark invite used
        .mockResolvedValueOnce({ rows: [{ id: 'sess-inv', expires_at: new Date(Date.now() + 86400000).toISOString() }] });

      const res = await request(app).post('/api/auth/invite/accept').send({
        token: 'valid-invite-token',
        password: 'StrongPassword1',
      });
      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe('newops@kraft.com');
      expect(res.body).toHaveProperty('refreshToken');
    });

    it('resets password and revokes all user sessions', async () => {
      query
        .mockResolvedValueOnce({
          rows: [{ id: 12, user_id: 6, is_active: true, status: 'active' }]
        })
        .mockResolvedValueOnce({ rows: [] }) // update password
        .mockResolvedValueOnce({ rows: [] }) // mark token used
        .mockResolvedValueOnce({ rows: [] }); // revoke sessions

      const res = await request(app).post('/api/auth/reset-password').send({
        token: 'reset-tok',
        newPassword: 'UpdatedPassword9',
      });
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/Password has been reset/i);
    });

    it('enforces strict invite-only rule for Google Sign-In', async () => {
      __resetGoogleJwksCacheForTests();
      process.env.GOOGLE_CLIENT_ID = 'test-google-client.apps.googleusercontent.com';

      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', use: 'sig', alg: 'RS256' };
      const idToken = jwt.sign(
        { sub: 'g-123', email: 'stranger@gmail.com', email_verified: true, name: 'Stranger' },
        privateKey,
        { algorithm: 'RS256', keyid: 'test-kid-1', audience: process.env.GOOGLE_CLIENT_ID, issuer: 'https://accounts.google.com', expiresIn: '5m' }
      );

      const originalFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ keys: [jwk] }),
      });

      query.mockResolvedValueOnce({ rows: [] }); // no matching staff user

      const res = await request(app).post('/api/auth/google').send({ credential: idToken, portalMode: 'employee' });
      global.fetch = originalFetch;

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('INVITE_REQUIRED');
    });
  });

  describe('First-Time Admin Setup & Config', () => {
    it('GET /api/auth/config reports needsAdminSetup: true when 0 active admins exist', async () => {
      query.mockResolvedValueOnce({ rows: [{ cnt: 0 }] });

      const res = await request(app).get('/api/auth/config');
      expect(res.status).toBe(200);
      expect(res.body.dbConnected).toBe(true);
      expect(res.body.needsAdminSetup).toBe(true);
    });

    it('POST /api/auth/admin-setup locks with 403 when an admin already exists', async () => {
      query.mockResolvedValueOnce({ rows: [{ cnt: 1 }] });

      const res = await request(app).post('/api/auth/admin-setup').send({
        name: 'Rogue Admin',
        email: 'rogue@kraft.com',
        password: 'Password1',
      });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/already exists/i);
    });

    it('POST /api/auth/admin-setup creates first admin when 0 admins exist', async () => {
      query
        .mockResolvedValueOnce({ rows: [{ cnt: 0 }] }) // admin count
        .mockResolvedValueOnce({ rows: [] }) // duplicate email check
        .mockResolvedValueOnce({ rows: [{ id: 1, name: 'Founder', email: 'founder@kraft.com', role: 'admin' }] }) // insert admin
        .mockResolvedValueOnce({ rows: [{ id: 'sess-boot', expires_at: new Date(Date.now() + 86400000).toISOString() }] }); // insert session

      const res = await request(app).post('/api/auth/admin-setup').send({
        name: 'Founder',
        email: 'founder@kraft.com',
        password: 'Password1',
      });

      expect(res.status).toBe(201);
      expect(res.body.user.role).toBe('admin');
      expect(res.body).toHaveProperty('token');
      expect(res.body).toHaveProperty('refreshToken');
    });
  });

  describe('Verified Email Change Flow', () => {
    it('POST /api/auth/request-email-change creates token and sends verification email', async () => {
      const token = jwt.sign({ id: 1, name: 'Admin', email: 'old@kraft.com', role: 'admin' }, process.env.JWT_SECRET);
      query
        .mockResolvedValueOnce({ rows: [] }) // duplicate check
        .mockResolvedValueOnce({ rows: [] }) // invalidate prior tokens
        .mockResolvedValueOnce({ rows: [] }); // insert token

      const res = await request(app)
        .post('/api/auth/request-email-change')
        .set('Authorization', `Bearer ${token}`)
        .send({ newEmail: 'new@kraft.com' });

      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/new@kraft\.com/i);
    });

    it('POST /api/auth/confirm-email-change updates email and revokes sessions', async () => {
      query
        .mockResolvedValueOnce({
          rows: [{ id: 5, user_id: 1, name: 'Admin', old_email: 'old@kraft.com', is_active: true, status: 'active', metadata: { newEmail: 'new@kraft.com' } }]
        })
        .mockResolvedValueOnce({ rows: [] }) // dup check
        .mockResolvedValueOnce({ rows: [] }) // update user email
        .mockResolvedValueOnce({ rows: [] }) // mark token used
        .mockResolvedValueOnce({ rows: [] }); // revoke sessions

      const res = await request(app).post('/api/auth/confirm-email-change').send({ token: 'email-chg-tok' });
      expect(res.status).toBe(200);
      expect(res.body.email).toBe('new@kraft.com');
    });
  });

  describe('Admin URL Sanitization', () => {
    it('strips accidental KEY= prefixes and ensures https://', () => {
      expect(sanitizeBaseUrl('ALLOWED_ORIGINS=agency.kraftyourtrip.com')).toBe('https://agency.kraftyourtrip.com');
      expect(sanitizeBaseUrl('https://ogh0e805f3.c37.airoapp.ai/')).toBe('https://ogh0e805f3.c37.airoapp.ai');
      expect(sanitizeBaseUrl('http://localhost:5174', 'https://ogh0e805f3.c37.airoapp.ai')).toBe('https://ogh0e805f3.c37.airoapp.ai');
    });
  });

  describe('Self-Registration & Email Verification Flow', () => {
    it('POST /api/auth/register creates pending_verification user and sends verification email', async () => {
      query
        .mockResolvedValueOnce({ rows: [] }) // no existing user
        .mockResolvedValueOnce({ rows: [{ id: 42 }] }) // insert user
        .mockResolvedValueOnce({ rows: [] }) // invalidate prior tokens
        .mockResolvedValueOnce({ rows: [] }); // insert verification token

      const res = await request(app)
        .post('/api/auth/register')
        .send({ name: 'Parth Employee', email: 'parthpatyl@gmail.com', password: 'Password123', requestedRole: 'sales' });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending_verification');
      expect(res.body.email).toBe('parthpatyl@gmail.com');
    });

    it('POST /api/auth/verify-email moves user to pending_approval and notifies admins', async () => {
      query
        .mockResolvedValueOnce({
          rows: [{ token_id: 9, user_id: 42, name: 'Parth Employee', email: 'parthpatyl@gmail.com', role: 'sales', status: 'pending_verification', is_active: true }]
        })
        .mockResolvedValueOnce({ rows: [] }) // update user status -> pending_approval
        .mockResolvedValueOnce({ rows: [] }) // mark token used
        .mockResolvedValueOnce({ rows: [{ email: 'parthpatyl@gmail.com' }] }); // active admins

      const res = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: 'valid-verify-tok' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('pending_approval');
    });

    it('POST /api/auth/login blocks pending_approval users with PENDING_APPROVAL', async () => {
      const hash = await bcrypt.hash('Password123', 10);
      query.mockResolvedValueOnce({
        rows: [{ id: 42, name: 'Parth Employee', email: 'parthpatyl@gmail.com', role: 'sales', password_hash: hash, is_active: true, status: 'pending_approval' }]
      });

      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'parthpatyl@gmail.com', password: 'Password123', portalMode: 'employee' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PENDING_APPROVAL');
    });
  });
});
