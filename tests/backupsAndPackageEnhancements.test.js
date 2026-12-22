import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockQuery = vi.fn();
vi.mock('../db/index.js', () => ({
  default: { end: vi.fn(), query: mockQuery },
  query: mockQuery,
  migrationsReady: Promise.resolve(),
  formatPgError: (e) => e?.message || 'DB error'
}));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-vitest-at-least-32-chars';

const { default: app } = await import('../server.js');
const {
  createDatabaseBackup,
  listBackups,
  resolveBackupFilePath,
  pruneOldBackups
} = await import('../src/services/backupService.js');

const adminToken = jwt.sign(
  { id: 'USR-ADMIN', email: 'admin@kraft.com', role: 'admin' },
  process.env.JWT_SECRET
);

const salesToken = jwt.sign(
  { id: 'USR-SALES', email: 'sales@kraft.com', role: 'sales' },
  process.env.JWT_SECRET
);

describe('Database Backup Service & Routes', () => {
  let tmpDir;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraft-backup-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates a backup snapshot across all tables and prunes older snapshots beyond retention', async () => {
    mockQuery.mockResolvedValue({ rows: [{ id: 'row-1' }] });

    const res = await createDatabaseBackup({ backupDir: tmpDir, retentionCount: 2, source: 'Unit Test' });
    expect(res.filename).toMatch(/^snapshot_.*\.json$/);
    expect(fs.existsSync(res.path)).toBe(true);
    expect(fs.existsSync(res.latestPath)).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(res.path, 'utf8'));
    expect(parsed).toHaveProperty('packages');
    expect(parsed).toHaveProperty('clients');
    expect(parsed).toHaveProperty('bookings');
    expect(parsed).toHaveProperty('enquiries');
    expect(parsed).toHaveProperty('users');

    // Create 2 more files with distinct names to test pruning
    fs.writeFileSync(path.join(tmpDir, 'snapshot_2025-01-01T00-00-00-000Z.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'snapshot_2025-01-02T00-00-00-000Z.json'), '{}');
    const pruned = pruneOldBackups(tmpDir, 2);
    expect(pruned.length).toBeGreaterThanOrEqual(1);
  });

  it('lists backups and prevents path traversal in resolveBackupFilePath', () => {
    fs.writeFileSync(path.join(tmpDir, 'snapshot_latest.json'), '{"ok":true}');
    fs.writeFileSync(path.join(tmpDir, 'snapshot_2026-01-01T00-00-00-000Z.json'), '{"ok":true}');

    const listed = listBackups(tmpDir);
    expect(listed.length).toBe(2);
    expect(listed[0].isLatest).toBe(true);

    expect(resolveBackupFilePath('../secret.json', tmpDir)).toBeNull();
    expect(resolveBackupFilePath('snapshot_latest.json', tmpDir)).not.toBeNull();
  });

  it('enforces admin permissions on GET/POST /api/backups', async () => {
    const unauth = await request(app).get('/api/backups');
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .post('/api/backups')
      .set('Authorization', `Bearer ${salesToken}`);
    expect(forbidden.status).toBe(403);

    const ok = await request(app)
      .get('/api/backups')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.backups)).toBe(true);
  });
});

describe('Package Enhancements (currency, specialNotes, visibility, days/nights)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps currency, specialNotes, isPublished, days, nights and returns native price for USD/EUR on public routes', async () => {
    const pkgRow = {
      id: 'PKG-EUR-1',
      name: 'Alpine Escape',
      duration: '08 Days / 07 Nights',
      days: 8,
      nights: 7,
      base_price: '1000',
      cost_price: '700',
      currency: 'EUR',
      special_notes: 'Schengen visa required.',
      is_published: true,
      region: 'Europe',
      slots_booked: 0,
      slots_total: 10,
      highlights: [],
      inclusions: [],
      exclusions: [],
      itinerary: [],
      category_ids: []
    };

    mockQuery
      .mockResolvedValueOnce({ rows: [pkgRow] })
      .mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

    const res = await request(app).get('/api/packages');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({
      id: 'PKG-EUR-1',
      currency: 'EUR',
      specialNotes: 'Schengen visa required.',
      isPublished: true,
      days: 8,
      nights: 7,
      price: 1000
    });
    expect(res.body[0]).not.toHaveProperty('originalPrice');
    expect(res.body[0]).not.toHaveProperty('usdPrice');
  });

  it('toggles visibility via PATCH /api/packages/:id/visibility', async () => {
    const updatedRow = {
      id: 'PKG-1',
      name: 'Seasonal Tour',
      duration: '05 Days / 04 Nights',
      base_price: '50000',
      currency: 'INR',
      is_published: false,
      region: 'Asia',
      slots_booked: 0,
      slots_total: 10,
      highlights: [],
      inclusions: [],
      exclusions: [],
      itinerary: []
    };

    mockQuery
      .mockResolvedValueOnce({ rows: [updatedRow] })
      .mockResolvedValueOnce({ rows: [{ value: { inrToUsdRate: 85, eurToInrRate: 90 } }] });

    const res = await request(app)
      .patch('/api/packages/PKG-1/visibility')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isPublished: false });

    expect(res.status).toBe(200);
    expect(res.body.isPublished).toBe(false);
  });
});
