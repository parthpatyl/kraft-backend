import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildPoolConfig } from '../db/index.js';

describe('Database Pool Config Precedence (Neon & GoDaddy)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NEON_DATABASE_URL;
    delete process.env.DATABASE_URL;
    delete process.env.DB_HOST;
    delete process.env.DB_PORT;
    delete process.env.DB_NAME;
    delete process.env.DB_USER;
    delete process.env.DB_PASSWORD;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('prioritizes NEON_DATABASE_URL over locked DB_HOST params and DATABASE_URL', () => {
    process.env.DB_HOST = 'locked-godaddy-host';
    process.env.DB_PORT = '5432';
    process.env.DB_NAME = 'godaddy_db';
    process.env.DB_USER = 'godaddy_user';
    process.env.DB_PASSWORD = 'locked';
    process.env.DATABASE_URL = 'postgres://old@old-host/old_db';
    process.env.NEON_DATABASE_URL = '  "NEON_DATABASE_URL=postgresql://neon_owner:secret@ep-test-pooler.aws.neon.tech/neondb?sslmode=require"  ';

    const cfg = buildPoolConfig();
    expect(cfg).toEqual({
      connectionString: 'postgresql://neon_owner:secret@ep-test-pooler.aws.neon.tech/neondb?sslmode=require',
      ssl: { rejectUnauthorized: false },
    });
  });

  it('prioritizes DATABASE_URL over DB_HOST when NEON_DATABASE_URL is unset', () => {
    process.env.DB_HOST = 'locked-godaddy-host';
    process.env.DATABASE_URL = 'postgresql://user:pass@ep-db.neon.tech/neondb?sslmode=require';

    const cfg = buildPoolConfig();
    expect(cfg).toEqual({
      connectionString: 'postgresql://user:pass@ep-db.neon.tech/neondb?sslmode=require',
      ssl: { rejectUnauthorized: false },
    });
  });

  it('falls back to DB_HOST split variables when no connection URI is set', () => {
    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = '5433';
    process.env.DB_NAME = 'local_db';
    process.env.DB_USER = 'pguser';
    process.env.DB_PASSWORD = 'pw';

    const cfg = buildPoolConfig();
    expect(cfg).toEqual({
      host: '127.0.0.1',
      port: 5433,
      database: 'local_db',
      user: 'pguser',
      password: 'pw',
      ssl: false,
    });
  });
});
