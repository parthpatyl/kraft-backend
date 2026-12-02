import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const { mockUpload, mockToFile, mockQuery } = vi.hoisted(() => ({
  mockUpload: vi.fn(),
  mockToFile: vi.fn(async (buf, name, opts) => ({ buf, name, opts })),
  mockQuery: vi.fn(),
}));

vi.mock('../db/index.js', () => ({
  query: mockQuery,
  getClient: vi.fn(),
  default: { query: mockQuery },
}));

vi.mock('@imagekit/nodejs', () => {
  return {
    default: vi.fn().mockImplementation(() => ({
      files: {
        upload: mockUpload,
      },
    })),
    toFile: mockToFile,
  };
});

import app from '../server.js';
import { sanitizeFolder } from '../routes/upload.js';

describe('ImageKit Upload & No-PG-Delivery Suite', () => {
  const originalEnv = { ...process.env };
  let authToken;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-chars-long';
    authToken = jwt.sign({ id: 1, role: 'admin' }, process.env.JWT_SECRET);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('sanitizeFolder cleans traversal and defaults safely', () => {
    expect(sanitizeFolder('')).toBe('uploads');
    expect(sanitizeFolder('../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeFolder('/packages/hero/')).toBe('packages/hero');
    expect(sanitizeFolder('!@#$%')).toBe('uploads');
  });

  it('returns 503 when ImageKit env vars are missing', async () => {
    delete process.env.IMAGEKIT_PUBLIC_KEY;
    delete process.env.IMAGEKIT_PRIVATE_KEY;
    delete process.env.IMAGEKIT_URL_ENDPOINT;

    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('image', Buffer.from('fake-webp-bytes'), {
        filename: 'test.webp',
        contentType: 'image/webp',
      });

    expect(res.status).toBe(503);
    expect(res.body.error).toContain('ImageKit is not configured');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('uploads WebP and AVIF images to ImageKit CDN and never writes to PostgreSQL', async () => {
    process.env.IMAGEKIT_PUBLIC_KEY = 'public_test_123';
    process.env.IMAGEKIT_PRIVATE_KEY = 'private_test_123';
    process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.imagekit.io/krafttest';

    mockUpload.mockResolvedValueOnce({
      url: 'https://ik.imagekit.io/krafttest/kraft-your-trip/packages/sample.avif',
      fileId: 'ik_file_123',
      filePath: '/kraft-your-trip/packages/sample.avif',
    });

    const res = await request(app)
      .post('/api/upload?folder=packages')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('image', Buffer.from('fake-avif-bytes'), {
        filename: 'sample.avif',
        contentType: 'image/avif',
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      imageUrl: 'https://ik.imagekit.io/krafttest/kraft-your-trip/packages/sample.avif',
      fullUrl: 'https://ik.imagekit.io/krafttest/kraft-your-trip/packages/sample.avif',
      fileId: 'ik_file_123',
      filePath: '/kraft-your-trip/packages/sample.avif',
    });
    expect(mockUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        folder: '/kraft-your-trip/packages',
        useUniqueFileName: true,
      })
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects SVG uploads', async () => {
    process.env.IMAGEKIT_PUBLIC_KEY = 'public_test_123';
    process.env.IMAGEKIT_PRIVATE_KEY = 'private_test_123';
    process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.imagekit.io/krafttest';

    const res = await request(app)
      .post('/api/upload')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('image', Buffer.from('<svg></svg>'), {
        filename: 'evil.svg',
        contentType: 'image/svg+xml',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('AVIF');
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('does not query PostgreSQL uploaded_assets when requesting missing /assets/* files', async () => {
    const res = await request(app).get('/assets/non-existent-file-12345.webp');
    expect(res.status).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
