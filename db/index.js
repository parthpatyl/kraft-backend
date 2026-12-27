import pg from 'pg';
import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const { Pool: PgPool } = pg;

const cleanEnv = (val) => (typeof val === 'string' ? val.trim().replace(/^['"]+|['"]+$/g, '') : '');

export const formatPgError = (err) => {
  if (!err) return 'Unknown error';
  if (err.message) return err.message;
  if (err.error?.message) return err.error.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map(e => e.message || e.code).filter(Boolean).join('; ');
  }
  return err.code || err.type || err.name || 'Unknown error';
};

const buildPoolConfig = () => {
  const dbUrl = cleanEnv(process.env.DATABASE_URL);
  const poolTimeouts = {
    connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS, 10) || 10000,
    statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS, 10) || 15000,
  };
  if (dbUrl) {
    const isLocal = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
    return {
      connectionString: dbUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      ...poolTimeouts,
    };
  }

  const dbHost = cleanEnv(process.env.DB_HOST);
  if (dbHost) {
    const isLocal = dbHost === 'localhost' || dbHost === '127.0.0.1';
    return {
      host: dbHost,
      port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 5432,
      database: cleanEnv(process.env.DB_NAME) || 'kraft_your_trip',
      user: cleanEnv(process.env.DB_USER) || 'postgres',
      password: process.env.DB_PASSWORD ? cleanEnv(String(process.env.DB_PASSWORD)) : undefined,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      ...poolTimeouts,
    };
  }

  return {
    connectionString: 'postgres://postgres@localhost:5432/kraft_your_trip',
    ssl: false,
    ...poolTimeouts,
  };
};

const createPool = () => {
  const dbUrl = cleanEnv(process.env.DATABASE_URL);
  const wsFlag = cleanEnv(process.env.USE_NEON_WEBSOCKET);
  const useNeonWs = wsFlag !== 'false' && (wsFlag === 'true' || dbUrl.includes('neon.tech'));

  if (useNeonWs && dbUrl) {
    neonConfig.webSocketConstructor = ws;
    console.log('[DB] Using @neondatabase/serverless WebSocket Pool (port 443)');
    return new NeonPool({
      connectionString: dbUrl,
      connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS, 10) || 10000,
      statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS, 10) || 15000,
    });
  }

  return new PgPool(buildPoolConfig());
};

const pool = createPool();
pool.on('error', (err) => {
  console.error('[DB] Unexpected pool error:', formatPgError(err));
});

export const query = (text, params) => pool.query(text, params);
export const getClient = () => pool.connect();
export default pool;

import { initialPackages, initialGroupDepartures, initialTestimonials, initialCorporatePackages } from './seedData.js';

// Auto-migrations: run on startup to add tables and columns that may not exist in legacy DBs
export const migrationsReady = (async () => {
  let ok = true;
  const migrate = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      if (err.code === '42P01') return; // table doesn't exist yet
      console.error(`[DB] Migration failed: ${label} — ${formatPgError(err)}`);
      ok = false;
    }
  };

  // 1. Ensure core tables exist first
  await migrate('create tables: packages, clients, bookings, settings, testimonials, group_departures, corporate', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clients (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        phone VARCHAR(50),
        status VARCHAR(50) DEFAULT 'Active',
        tier VARCHAR(50) DEFAULT 'Silver',
        historical_ltv NUMERIC DEFAULT 0,
        historical_bookings_count INTEGER DEFAULT 0,
        avatar TEXT,
        preferences JSONB,
        passport JSONB,
        visa JSONB,
        emergency_contact JSONB,
        wallet_balance NUMERIC(12,2) DEFAULT 0,
        notes TEXT,
        last_contact VARCHAR(50),
        travel_destination VARCHAR(255),
        travel_date DATE,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        logs JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(50) PRIMARY KEY,
        value JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS packages (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        duration VARCHAR(50) NOT NULL,
        base_price NUMERIC(12,2) NOT NULL,
        cost_price NUMERIC(12,2),
        tax_rate NUMERIC(4,1) DEFAULT 5,
        tax_inclusive BOOLEAN DEFAULT TRUE,
        region VARCHAR(100) NOT NULL,
        category VARCHAR(50) DEFAULT 'standard',
        slots_booked INTEGER DEFAULT 0,
        slots_total INTEGER NOT NULL,
        trend VARCHAR(50),
        inclusions_selection JSONB,
        hero_image TEXT,
        card_image TEXT,
        description TEXT,
        highlights TEXT[],
        inclusions TEXT[],
        exclusions TEXT[],
        itinerary JSONB,
        best_month VARCHAR(50),
        cta_badge VARCHAR(100),
        is_bespoke BOOLEAN DEFAULT FALSE,
        terms_and_conditions TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS testimonials (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        location VARCHAR(255),
        avatar TEXT,
        rating INTEGER NOT NULL,
        text TEXT NOT NULL,
        package VARCHAR(255),
        images JSONB DEFAULT '[]'::jsonb,
        type VARCHAR(20) DEFAULT 'consumer',
        company VARCHAR(255),
        role VARCHAR(100) DEFAULT 'Customer',
        status VARCHAR(50) DEFAULT 'approved',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS group_departures (
        id SERIAL PRIMARY KEY,
        package_id VARCHAR(50) REFERENCES packages(id) ON DELETE CASCADE,
        title VARCHAR(255),
        departure_date DATE NOT NULL,
        return_date DATE,
        slots_total INTEGER NOT NULL DEFAULT 20,
        slots_booked INTEGER DEFAULT 0,
        price_modifier NUMERIC(12,2) DEFAULT 0,
        cost_price NUMERIC(12,2) DEFAULT 0,
        cta_badge VARCHAR(100),
        inclusions TEXT[],
        exclusions TEXT[],
        highlights TEXT[],
        itinerary JSONB DEFAULT '[]'::jsonb,
        status VARCHAR(50) DEFAULT 'scheduled',
        notes TEXT,
        terms_and_conditions TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS corporate_packages (
        id SERIAL PRIMARY KEY,
        destination VARCHAR(255) NOT NULL,
        nights VARCHAR(50),
        starting_price NUMERIC(10,2),
        currency VARCHAR(3) NOT NULL DEFAULT 'INR',
        category VARCHAR(50) NOT NULL,
        image_url TEXT,
        description TEXT,
        highlights TEXT[],
        is_active BOOLEAN DEFAULT true,
        display_order INTEGER DEFAULT 0,
        terms_and_conditions TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS corporate_leads (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        mobile VARCHAR(20) NOT NULL,
        work_email VARCHAR(255) NOT NULL,
        company_name VARCHAR(255) NOT NULL,
        message TEXT,
        status VARCHAR(50) DEFAULT 'new',
        per_person_rate NUMERIC(12,2),
        group_size INTEGER,
        discount_type VARCHAR(10),
        discount_value NUMERIC(10,2),
        tax_rate NUMERIC(4,1) DEFAULT 5,
        tax_inclusive BOOLEAN DEFAULT TRUE,
        submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS corporate_clients (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        logo_url TEXT,
        industry VARCHAR(255),
        display_order INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT true
      );

      CREATE TABLE IF NOT EXISTS bookings (
        id VARCHAR(50) PRIMARY KEY,
        client_name VARCHAR(255) NOT NULL,
        client_id VARCHAR(50) REFERENCES clients(id) ON DELETE SET NULL,
        package_name VARCHAR(255) NOT NULL,
        package_id VARCHAR(50) REFERENCES packages(id) ON DELETE SET NULL,
        departure_id INTEGER REFERENCES group_departures(id) ON DELETE SET NULL,
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        tax_amount NUMERIC(10,2) DEFAULT 0,
        net_amount NUMERIC(12,2),
        discount_type VARCHAR(10),
        discount_value NUMERIC(10,2),
        departure_date DATE NOT NULL,
        status VARCHAR(50) DEFAULT 'Pending',
        agent VARCHAR(100),
        guests INTEGER DEFAULT 1,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        child_ages JSONB DEFAULT '[]'::jsonb,
        group_members JSONB DEFAULT '[]'::jsonb,
        notes TEXT,
        start_date DATE,
        end_date DATE,
        progress JSONB DEFAULT '{"quoteSent": true, "depositPaid": false, "flightsConfirmed": false, "finalPayment": false}'::jsonb,
        cancellation_reason TEXT,
        lead_source VARCHAR(100),
        referral_name VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
  });

  await migrate('packages: is_bespoke', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS is_bespoke BOOLEAN DEFAULT FALSE`)
  );
  await migrate('packages: cost_price', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS cost_price NUMERIC(12,2)`)
  );
  await migrate('packages: tax_rate', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(4,1) DEFAULT 5`)
  );
  await migrate('packages: tax_inclusive', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN DEFAULT TRUE`)
  );
  await migrate('packages: terms_and_conditions', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS terms_and_conditions TEXT`)
  );
  await migrate('group_departures: cost_price', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS cost_price NUMERIC(10,2) DEFAULT 0`)
  );
  await migrate('group_departures: cta_badge', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS cta_badge VARCHAR(100)`)
  );
  await migrate('group_departures: inclusions', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS inclusions TEXT[] DEFAULT '{}'`)
  );
  await migrate('group_departures: exclusions', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS exclusions TEXT[] DEFAULT '{}'`)
  );
  await migrate('group_departures: highlights', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS highlights TEXT[] DEFAULT '{}'`)
  );
  await migrate('group_departures: itinerary', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS itinerary JSONB DEFAULT '[]'::jsonb`)
  );
  await migrate('group_departures: terms_and_conditions', () =>
    pool.query(`ALTER TABLE group_departures ADD COLUMN IF NOT EXISTS terms_and_conditions TEXT`)
  );
  await migrate('corporate_packages: terms_and_conditions', () =>
    pool.query(`ALTER TABLE corporate_packages ADD COLUMN IF NOT EXISTS terms_and_conditions TEXT`)
  );
  await migrate('corporate_packages: itinerary', () =>
    pool.query(`ALTER TABLE corporate_packages ADD COLUMN IF NOT EXISTS itinerary JSONB DEFAULT '[]'::jsonb`)
  );
  await migrate('corporate_packages: currency', () =>
    pool.query(`ALTER TABLE corporate_packages ADD COLUMN IF NOT EXISTS currency VARCHAR(3) NOT NULL DEFAULT 'INR'`)
  );

  await migrate('clients: wallet_balance type', async () => {
    const wbCheck = await pool.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name='clients' AND column_name='wallet_balance'`
    );
    if (wbCheck.rows[0]?.data_type === 'character varying') {
      await pool.query(`ALTER TABLE clients ALTER COLUMN wallet_balance DROP DEFAULT`);
      await pool.query(`
        ALTER TABLE clients ALTER COLUMN wallet_balance TYPE NUMERIC(12,2)
        USING CAST(
          NULLIF(regexp_replace(regexp_replace(COALESCE(wallet_balance,'0'), ',', '', 'g'), '[^0-9.-]', '', 'g'), '')
          AS NUMERIC(12,2)
        )
      `);
      await pool.query(`ALTER TABLE clients ALTER COLUMN wallet_balance SET DEFAULT 0`);
    }
  });

  await migrate('bookings: tax_amount', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(10,2) DEFAULT 0`)
  );
  await migrate('bookings: net_amount', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS net_amount NUMERIC(12,2) DEFAULT 0`)
  );
  await migrate('bookings: discount_type', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS discount_type VARCHAR(10)`)
  );
  await migrate('bookings: discount_value', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2)`)
  );

  await migrate('bookings: group_members', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS group_members JSONB DEFAULT '[]'::jsonb`)
  );
  await migrate('bookings: progress', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS progress JSONB DEFAULT '{"quoteSent": true, "depositPaid": false, "flightsConfirmed": false, "vouchersIssued": false}'::jsonb`)
  );
  await migrate('bookings: cancellation_reason', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancellation_reason TEXT`)
  );
  await migrate('bookings: lead_source', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS lead_source VARCHAR(100)`)
  );
  await migrate('bookings: referral_name', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS referral_name VARCHAR(255)`)
  );

  await migrate('bookings: progress_final_payment', async () => {
    await pool.query(`ALTER TABLE bookings ALTER COLUMN progress SET DEFAULT '{"quoteSent": true, "depositPaid": false, "flightsConfirmed": false, "finalPayment": false}'::jsonb`);
    await pool.query(`
      UPDATE bookings 
      SET progress = (COALESCE(progress, '{"quoteSent": true, "depositPaid": false, "flightsConfirmed": false, "vouchersIssued": false}'::jsonb) - 'vouchersIssued') || 
                     jsonb_build_object('finalPayment', COALESCE((progress->>'vouchersIssued')::boolean, false))
      WHERE progress IS NOT NULL
    `);
  });

  await migrate('bookings: amount type', async () => {
    const amtCheck = await pool.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name='bookings' AND column_name='amount'`
    );
    if (amtCheck.rows[0]?.data_type === 'character varying') {
      await pool.query(`
        ALTER TABLE bookings ALTER COLUMN amount TYPE NUMERIC(12,2)
        USING CAST(
          NULLIF(regexp_replace(regexp_replace(COALESCE(amount,'0'), ',', '', 'g'), '[^0-9.-]', '', 'g'), '')
          AS NUMERIC(12,2)
        )
      `);
      await pool.query(`ALTER TABLE bookings ALTER COLUMN amount SET DEFAULT 0`);
      await pool.query(`ALTER TABLE bookings ALTER COLUMN amount SET NOT NULL`);
      await pool.query(`UPDATE bookings SET net_amount = amount WHERE net_amount IS NULL`);
    }
  });

  await migrate('users: create table', () =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(50) DEFAULT 'admin',
        avatar_url TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
  );

  await migrate('users: last_active_at', () =>
    pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ`)
  );

  await migrate('users: lifecycle, google & status columns', async () => {
    await pool.query(`ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL`);
    await pool.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255),
        ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(30) NOT NULL DEFAULT 'password',
        ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    `);
  });

  await migrate('user_sessions: create table', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        refresh_token_hash VARCHAR(255) NOT NULL,
        portal_mode VARCHAR(20) NOT NULL DEFAULT 'employee',
        device_label VARCHAR(120),
        user_agent TEXT,
        ip_address VARCHAR(64),
        remember_me BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at TIMESTAMPTZ NOT NULL,
        last_used_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_refresh_hash ON user_sessions(refresh_token_hash)`);
  });

  await migrate('auth_tokens: create table', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS auth_tokens (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(30) NOT NULL,
        token_hash VARCHAR(255) NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_auth_tokens_lookup ON auth_tokens(type, token_hash)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_type ON auth_tokens(user_id, type)`);
    await pool.query(`ALTER TABLE auth_tokens ADD COLUMN IF NOT EXISTS metadata JSONB`);
  });

  await migrate('notifications: create table', () =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        message TEXT NOT NULL,
        type VARCHAR(20) DEFAULT 'system',
        read BOOLEAN DEFAULT FALSE,
        user_id INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
  );

  await migrate('notifications: user_id column', () =>
    pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id INTEGER`)
  );

  await migrate('notifications: link columns', () =>
    pool.query(`
      ALTER TABLE notifications
        ADD COLUMN IF NOT EXISTS link_url TEXT,
        ADD COLUMN IF NOT EXISTS link_type VARCHAR(20)
    `)
  );

  await migrate('corporate_leads: financial columns', async () => {
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS per_person_rate NUMERIC(12,2)`);
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS group_size INTEGER`);
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS discount_type VARCHAR(10)`);
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2)`);
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(4,1) DEFAULT 5`);
    await pool.query(`ALTER TABLE corporate_leads ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN DEFAULT TRUE`);
    await pool.query(`ALTER TABLE corporate_leads DROP COLUMN IF EXISTS estimated_value`);
  });

  await migrate('approvals: create table', () =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        requested_by INTEGER NOT NULL,
        requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        payload JSONB NOT NULL,
        reason TEXT,
        status TEXT DEFAULT 'pending',
        reviewed_by INTEGER,
        reviewed_at TIMESTAMP,
        reviewer_note TEXT,
        executed_at TIMESTAMP,
        expires_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
  );

  await migrate('bookings: special_directives', async () => {
    await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS special_directives JSONB DEFAULT '[]'::jsonb`);
    // Seed existing bookings with mock/default directives so the UI looks complete right away
    await pool.query(`
      UPDATE bookings 
      SET special_directives = '["VIP Priority Lounge", "Dietary: Gluten-Free", "Window Seats Preferred"]'::jsonb
      WHERE special_directives IS NULL OR special_directives = '[]'::jsonb
    `);
  });

  await migrate('enquiries: create table', () =>
    pool.query(`
      CREATE TABLE IF NOT EXISTS enquiries (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        destination VARCHAR(255) NOT NULL,
        travel_date DATE NOT NULL,
        guests INTEGER NOT NULL DEFAULT 1,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        preferences JSONB,
        status VARCHAR(20) DEFAULT 'logged',
        submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
  );

  await migrate('enquiries: status column', () =>
    pool.query(`ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'logged'`)
  );

  await migrate('enquiries: travel_date nullable', () =>
    pool.query(`ALTER TABLE enquiries ALTER COLUMN travel_date DROP NOT NULL`)
  );
  await migrate('enquiries: lead_source', () =>
    pool.query(`ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS lead_source VARCHAR(100)`)
  );
  await migrate('enquiries: referral_name', () =>
    pool.query(`ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS referral_name VARCHAR(255)`)
  );

  await migrate('clients: travel_destination, travel_date, adults, children', () =>
    pool.query(`
      ALTER TABLE clients
        ADD COLUMN IF NOT EXISTS travel_destination VARCHAR(255),
        ADD COLUMN IF NOT EXISTS travel_date DATE,
        ADD COLUMN IF NOT EXISTS adults INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS children INTEGER NOT NULL DEFAULT 0
    `)
  );

  await migrate('bookings: adults, children', () =>
    pool.query(`
      ALTER TABLE bookings
        ADD COLUMN IF NOT EXISTS adults INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS children INTEGER NOT NULL DEFAULT 0
    `)
  );
  await migrate('bookings: child_ages', () =>
    pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS child_ages JSONB DEFAULT '[]'::jsonb`)
  );

  await migrate('enquiries: adults, children', () =>
    pool.query(`
      ALTER TABLE enquiries
        ADD COLUMN IF NOT EXISTS adults INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS children INTEGER NOT NULL DEFAULT 0
    `)
  );

  await migrate('speciality_categories: image_url column', async () => {
    await pool.query(`ALTER TABLE speciality_categories ADD COLUMN IF NOT EXISTS image_url TEXT`);
  });

  await migrate('settings: seed destination_carousel default', async () => {
    await pool.query(
      `INSERT INTO settings (key, value)
       VALUES ('destination_carousel', $1)
       ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify([])]
    );
  });

  await migrate('speciality_categories: create table & seed', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS speciality_categories (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        subtitle TEXT,
        keyword VARCHAR(100) NOT NULL,
        icon_name VARCHAR(50) DEFAULT 'Compass',
        icon_color VARCHAR(50) DEFAULT 'text-blue-600',
        icon_bg VARCHAR(50) DEFAULT 'bg-blue-50',
        accent_color VARCHAR(50) DEFAULT 'text-blue-400',
        default_count INTEGER DEFAULT 20,
        sort_order INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Seed default 8 categories if table is empty
    const check = await pool.query(`SELECT COUNT(*)::int FROM speciality_categories`);
    if (check.rows[0].count === 0) {
      const defaults = [
        ['adventure', 'Adventure', 'Thrilling treks & expeditions', 'Adventure', 'Compass', 'text-blue-600', 'bg-blue-50', 'text-blue-400 group-hover:text-blue-300', 24, 1],
        ['wellness', 'Wellness', 'Rejuvenate mind & body', 'Wellness', 'Sparkles', 'text-teal-600', 'bg-teal-50', 'text-teal-400 group-hover:text-teal-300', 18, 2],
        ['honeymoon', 'Honeymoon', 'Romantic getaways', 'Honeymoon', 'Heart', 'text-rose-500', 'bg-rose-50', 'text-rose-400 group-hover:text-rose-300', 31, 3],
        ['wildlife', 'Wildlife', 'Safari & nature tours', 'Wildlife', 'Binoculars', 'text-emerald-600', 'bg-emerald-50', 'text-emerald-400 group-hover:text-emerald-300', 15, 4],
        ['culinary', 'Culinary', 'Taste the world', 'Culinary', 'Utensils', 'text-amber-600', 'bg-amber-50', 'text-amber-400 group-hover:text-amber-300', 22, 5],
        ['cruises', 'Cruises', 'Sail the seas in style', 'Cruise', 'Ship', 'text-sky-600', 'bg-sky-50', 'text-sky-400 group-hover:text-sky-300', 9, 6],
        ['photography', 'Photography', 'Capture stunning moments', 'Photography', 'Camera', 'text-purple-600', 'bg-purple-50', 'text-purple-400 group-hover:text-purple-300', 11, 7],
        ['group-tours', 'Group Tours', 'Travel with like-minded people', 'Group', 'Users', 'text-indigo-600', 'bg-indigo-50', 'text-indigo-400 group-hover:text-indigo-300', 27, 8],
      ];
      for (const row of defaults) {
        await pool.query(
          `INSERT INTO speciality_categories 
            (id, name, subtitle, keyword, icon_name, icon_color, icon_bg, accent_color, default_count, sort_order, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true)
           ON CONFLICT (id) DO NOTHING`,
          row
        );
      }
    }
  });

  await migrate('package_speciality_categories: create table & seed', async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS package_speciality_categories (
        package_id VARCHAR(50) REFERENCES packages(id) ON DELETE CASCADE,
        category_id VARCHAR(50) REFERENCES speciality_categories(id) ON DELETE CASCADE,
        PRIMARY KEY (package_id, category_id)
      )
    `);

    await pool.query(`
      INSERT INTO package_speciality_categories (package_id, category_id)
      SELECT p.id, c.id
      FROM packages p
      CROSS JOIN speciality_categories c
      WHERE 
          LOWER(p.name) LIKE '%' || LOWER(c.keyword) || '%' OR
          LOWER(p.description) LIKE '%' || LOWER(c.keyword) || '%' OR
          LOWER(p.region) LIKE '%' || LOWER(c.keyword) || '%' OR
          LOWER(p.category) LIKE '%' || LOWER(c.keyword) || '%' OR
          EXISTS (
              SELECT 1 FROM unnest(p.highlights) h WHERE LOWER(h) LIKE '%' || LOWER(c.keyword) || '%'
          ) OR
          EXISTS (
              SELECT 1 FROM unnest(p.inclusions) inc WHERE LOWER(inc) LIKE '%' || LOWER(c.keyword) || '%'
          )
      ON CONFLICT DO NOTHING
    `);
  });

  await migrate('testimonials: role & status columns', async () => {
    await pool.query(`ALTER TABLE testimonials ADD COLUMN IF NOT EXISTS role VARCHAR(100) DEFAULT 'Customer'`);
    await pool.query(`ALTER TABLE testimonials ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'approved'`);
  });

  await migrate('non-destructive baseline seed: packages, group_departures, corporate, testimonials', async () => {
    if (process.env.ENABLE_AUTO_SEED !== 'true') {
      return;
    }

    // 1. Seed packages if fewer than 4 packages exist
    const pkgCountRes = await pool.query(`SELECT COUNT(*)::int FROM packages`);
    if (pkgCountRes.rows[0].count < 4) {
      for (const pkg of initialPackages) {
        await pool.query(
          `INSERT INTO packages (id, name, duration, base_price, cost_price, tax_rate, tax_inclusive, region, category, slots_booked, slots_total, trend, inclusions_selection, hero_image, card_image, description, highlights, inclusions, exclusions, itinerary, cta_badge, is_bespoke)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
           ON CONFLICT (id) DO NOTHING`,
          [
            pkg.id,
            pkg.name,
            pkg.duration,
            pkg.basePrice,
            pkg.costPrice ?? null,
            pkg.taxRate ?? 5,
            pkg.taxInclusive ?? true,
            pkg.region,
            pkg.category ?? 'standard',
            pkg.slots?.booked ?? 0,
            pkg.slots?.total ?? 20,
            pkg.trend,
            JSON.stringify(pkg.inclusionsSelection),
            pkg.heroImage,
            pkg.cardImage,
            pkg.description,
            pkg.highlights,
            pkg.inclusions,
            pkg.exclusions,
            JSON.stringify(pkg.itinerary),
            pkg.ctaBadge || null,
            pkg.isBespoke || false
          ]
        );
      }
    }

    // 2. Seed group departures if empty
    const depCountRes = await pool.query(`SELECT COUNT(*)::int FROM group_departures`);
    if (depCountRes.rows[0].count === 0) {
      for (const dep of initialGroupDepartures) {
        await pool.query(
          `INSERT INTO group_departures (package_id, title, departure_date, return_date, slots_total, slots_booked, price_modifier, cost_price, cta_badge, inclusions, exclusions, highlights, itinerary, status, notes, terms_and_conditions)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT DO NOTHING`,
          [
            dep.packageId,
            dep.title,
            dep.departureDate,
            dep.returnDate,
            dep.slotsTotal,
            dep.slotsBooked,
            dep.priceModifier,
            dep.costPrice,
            dep.ctaBadge,
            dep.inclusions,
            dep.exclusions,
            dep.highlights,
            JSON.stringify(dep.itinerary || []),
            dep.status,
            dep.notes,
            dep.termsAndConditions
          ]
        );
      }
    }

    // 3. Seed testimonials if fewer than 5 exist
    const testCountRes = await pool.query(`SELECT COUNT(*)::int FROM testimonials`);
    if (testCountRes.rows[0].count < 5) {
      for (const t of initialTestimonials) {
        const check = await pool.query(`SELECT id FROM testimonials WHERE name = $1 LIMIT 1`, [t.name]);
        if (check.rows.length === 0) {
          await pool.query(
            `INSERT INTO testimonials (name, location, avatar, rating, text, package, type, role, company, images, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'approved')`,
            [
              t.name,
              t.location,
              t.avatar,
              t.rating,
              t.text,
              t.package,
              t.type || 'consumer',
              t.role || 'Customer',
              t.company || '',
              JSON.stringify(t.images || [])
            ]
          );
        }
      }
    }

    // 4. Seed corporate packages if empty
    const corpCountRes = await pool.query(`SELECT COUNT(*)::int FROM corporate_packages`);
    if (corpCountRes.rows[0].count === 0) {
      for (const c of initialCorporatePackages) {
        await pool.query(
          `INSERT INTO corporate_packages (destination, nights, starting_price, category, image_url, description, highlights)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            c.destination,
            c.nights,
            c.startingPrice,
            c.category,
            c.imageUrl,
            c.description,
            c.highlights
          ]
        );
      }
    }
  });

  await migrate('packages: state column for India bifurcation', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS state VARCHAR(100)`)
  );
  await migrate('packages: country column for continent country bifurcation', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS country VARCHAR(100)`)
  );
  await migrate('packages: cities column for destination city capsules', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS cities TEXT[] DEFAULT '{}'`)
  );
  await migrate('packages: year column for season/edition year badge', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS year VARCHAR(20)`)
  );
  await migrate('packages: compare_at_price column for strikethrough pricing', () =>
    pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS compare_at_price NUMERIC(12,2)`)
  );
  await migrate('reconcile slots_booked from Confirmed bookings only', async () => {
    await pool.query(`
      UPDATE packages p
      SET slots_booked = COALESCE((
        SELECT SUM(COALESCE(b.guests, 1))
        FROM bookings b
        WHERE b.package_id = p.id AND b.status IN ('Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed')
      ), 0)
      WHERE p.slots_booked IS DISTINCT FROM COALESCE((
        SELECT SUM(COALESCE(b.guests, 1))
        FROM bookings b
        WHERE b.package_id = p.id AND b.status IN ('Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed')
      ), 0)
    `);
    await pool.query(`
      UPDATE group_departures d
      SET slots_booked = COALESCE((
        SELECT SUM(COALESCE(b.guests, 1))
        FROM bookings b
        WHERE b.departure_id = d.id AND b.status IN ('Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed')
      ), 0)
      WHERE d.slots_booked IS DISTINCT FROM COALESCE((
        SELECT SUM(COALESCE(b.guests, 1))
        FROM bookings b
        WHERE b.departure_id = d.id AND b.status IN ('Confirmed', 'Deposit Paid', 'In Progress', 'Paid', 'Completed')
      ), 0)
    `);
  });
  await migrate('bookings: short_ref alias', async () => {
    await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS short_ref VARCHAR(20)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_short_ref ON bookings(short_ref) WHERE short_ref IS NOT NULL`);
  });
  await migrate('enquiries: short_ref alias', async () => {
    await pool.query(`ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS short_ref VARCHAR(20)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_enquiries_short_ref ON enquiries(short_ref) WHERE short_ref IS NOT NULL`);
  });

  if (ok) {
    console.log('[DB] Pricing migrations and baseline seeds complete');
  } else {
    console.warn('[DB] Some migrations failed — app may behave unexpectedly');
  }
})();
