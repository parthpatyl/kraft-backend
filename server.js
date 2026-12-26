import express from 'express';
import compression from 'compression';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { query, formatPgError } from './db/index.js';

const getPgErrorMessage = (err) => {
  if (typeof formatPgError === 'function') return formatPgError(err);
  if (!err) return 'Unknown error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => e.message || e.code).filter(Boolean).join('; ');
  }
  return err.code || err.name || 'Unknown error';
};

import requireAuth from './middleware/requireAuth.js';
import { apiLimiter } from './middleware/rateLimiter.js';
import { requestObservability } from './middleware/observability.js';
import packagesRouter from './routes/packages.js';
import clientsRouter from './routes/clients.js';
import bookingsRouter from './routes/bookings.js';
import settingsRouter from './routes/settings.js';
import testimonialsRouter from './routes/testimonials.js';
import destinationsRouter from './routes/destinations.js';
import groupDeparturesRouter from './routes/groupDepartures.js';
import corporatePackagesRouter from './routes/corporatePackages.js';
import corporateLeadsRouter from './routes/corporateLeads.js';
import corporateClientsRouter from './routes/corporateClients.js';
import uploadRouter from './routes/upload.js';
import weatherRouter from './routes/weather.js';
import authRouter from './routes/auth.js';
import notificationsRouter from './routes/notifications.js';
import usersRouter from './routes/users.js';
import approvalsRouter from './routes/approvals.js';
import statsRouter from './routes/stats.js';
import specialityCategoriesRouter from './routes/specialityCategories.js';
import navigationRouter from './routes/navigation.js';
import backupsRouter from './routes/backups.js';
import enquiryRouter from './src/routes/enquiry.routes.js';
import { createDatabaseBackup } from './src/services/backupService.js';
import logger from './src/utils/logger.js';
import { verifyConnection, verifyConnectionDetailed, createTransporter } from './src/services/emailService.js';
import { getQueueStats } from './src/services/emailQueue.js';
import withTimeout from './src/utils/withTimeout.js';

import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '.env') });

const PORT = process.env.PORT || 3000;

// Validate JWT_SECRET security configuration on startup
let jwtSecret = process.env.JWT_SECRET;
const isProd = process.env.NODE_ENV === 'production';
const placeholders = ['your-jwt-secret-here', 'your-jwt-secret-placeholder', 'placeholder', 'dev-secret'];

const isSecretWeak = !jwtSecret || jwtSecret.length < 32 || placeholders.includes(jwtSecret.toLowerCase());

if (isSecretWeak) {
  if (isProd) {
    logger.warn('WARNING: JWT_SECRET not configured or weak in production. Generating secure temporary secret.');
    process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  } else {
    console.warn('\n======================================================================');
    console.warn('WARNING: JWT_SECRET is not configured, is too short (< 32 chars), or');
    console.warn('uses a default placeholder value.');
    console.warn('Please update JWT_SECRET in your .env file for security.');
    console.warn('======================================================================\n');
  }
}

const app = express();

// Trust reverse proxies (Render, Cloudflare, Vercel) for accurate client IP identification
app.set('trust proxy', 1);

// HTTP Compression (Brotli on Node 18+ / Gzip fallback)
app.use(compression({ threshold: 1024 }));

// Request correlation ID, rolling P95 latency tracking, and global request timeout
app.use(requestObservability({
  timeoutMs: parseInt(process.env.API_REQUEST_TIMEOUT_MS, 10) || 30_000,
}));

// HTTP Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Helper to normalize origins (strips trailing slashes, surrounding quotes, and whitespace)
const normalizeOrigin = (val) => {
  if (!val || typeof val !== 'string') return '';
  return val.trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, '');
};

// Explicit CORS Whitelist configuration including production Vercel, custom domains & Render origins
const staticAllowedOrigins = [
  'https://agency.kraftyourtrip.com',
  'https://www.kraftyourtrip.com',
  'https://kraftyourtrip.com',
  'https://travel-agency-dash.vercel.app',
  'https://travel-customer-panel.vercel.app',
  'https://kraft-backend-ndss.onrender.com',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  'http://localhost:5000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5000',
  ...(process.env.APP_URL ? [normalizeOrigin(process.env.APP_URL)] : []),
  ...(process.env.ADMIN_URL ? [normalizeOrigin(process.env.ADMIN_URL)] : []),
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => normalizeOrigin(s)) : [])
].filter(Boolean);

const isOriginAllowed = (origin) => {
  // Allow non-browser requests (e.g. mobile apps, curl, server-to-server, tests)
  if (!origin) return true;
  const cleanOrigin = normalizeOrigin(origin);
  if (staticAllowedOrigins.includes(cleanOrigin)) return true;
  // Allow all kraftyourtrip.com subdomains and root domain (HTTP or HTTPS)
  if (/^https?:\/\/(?:[a-z0-9-]+\.)*kraftyourtrip\.com$/i.test(cleanOrigin)) return true;
  // Allow only our known Vercel deployment and preview subdomains
  if (/^https:\/\/(travel-agency-dash|travel-customer-panel)(-[a-z0-9-]+)?\.vercel\.app$/i.test(cleanOrigin)) return true;
  // Allow localhost / 127.0.0.1 on any port in development
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/.test(cleanOrigin)) return true;
  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'Range'],
  exposedHeaders: ['Content-Range', 'X-Content-Range', 'Authorization'],
  maxAge: 86400 // Cache preflight for 24 hours
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// General API rate limiter
app.use('/api', apiLimiter);

app.use(express.json());

// Serve any local static assets (Neon PostgreSQL is never used for binary image storage/delivery)
app.use('/assets', express.static(path.join(__dirname, 'assets'), {
  maxAge: '7d',
  immutable: true,
  etag: true,
  lastModified: true
}));

// Auth routes (no auth required)
app.use('/api/auth', authRouter);

// Register API routes and apply authentication middleware selectively
app.use('/api/packages', packagesRouter);
app.use('/api/clients', clientsRouter);
app.use('/api/bookings', bookingsRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/testimonials', testimonialsRouter);
app.use('/api/destinations', destinationsRouter);
app.use('/api/group-departures', groupDeparturesRouter);
app.use('/api/corporate-packages', corporatePackagesRouter);
app.use('/api/corporate-leads', corporateLeadsRouter);
app.use('/api/corporate-clients', corporateClientsRouter);
app.use('/api/upload', requireAuth, uploadRouter);
app.use('/api/weather', weatherRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/users', usersRouter);
app.use('/api/approvals', approvalsRouter);
app.use('/api/stats', statsRouter);
app.use('/api/speciality-categories', specialityCategoriesRouter);
app.use('/api/navigation', navigationRouter);
app.use('/api/backups', backupsRouter);

// Enquiry routes (SMTP-powered)
app.use('/api/enquiries', enquiryRouter);

function sanitizeRedirectId(rawId) {
  if (!rawId || typeof rawId !== 'string') return '';
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  return encodeURIComponent(cleaned);
}

// Redirect backend enquiry links to customer site
app.get('/enquiry/:id', (req, res) => {
  const safeId = sanitizeRedirectId(req.params.id);
  const frontendUrl = process.env.APP_URL || 'http://localhost:5173';
  res.redirect(`${frontendUrl}/enquiry/${safeId}`);
});

// Redirect backend admin enquiry links to admin site
app.get('/admin/enquiries/:id', (req, res) => {
  const safeId = sanitizeRedirectId(req.params.id);
  const adminUrl = process.env.ADMIN_URL || 'http://localhost:5174';
  res.redirect(`${adminUrl}/enquiries/${safeId}`);
});

app.get('/enquiries/:id', (req, res) => {
  const safeId = sanitizeRedirectId(req.params.id);
  const adminUrl = process.env.ADMIN_URL || 'http://localhost:5174';
  res.redirect(`${adminUrl}/enquiries/${safeId}`);
});

// Health check with DB, SMTP and Redis status
const healthCheckHandler = async (req, res) => {
  const start = Date.now();
  const HEALTH_TIMEOUT_MS = parseInt(process.env.HEALTH_CHECK_TIMEOUT_MS, 10) || 5000;
  const SMTP_TIMEOUT_MS = parseInt(process.env.SMTP_HEALTH_CHECK_TIMEOUT_MS, 10) || 2500;
  const DB_TIMEOUT_MS = parseInt(process.env.DB_HEALTH_CHECK_TIMEOUT_MS, 10) || 1500;

  try {
    const [dbStatus, smtpResult, queueStats] = await Promise.all([
      withTimeout(query('SELECT 1'), DB_TIMEOUT_MS, 'DB check')
        .then(() => ({ connected: true }))
        .catch((err) => ({
          connected: false,
          code: err?.code || null,
          error: getPgErrorMessage(err),
        })),
      withTimeout(verifyConnectionDetailed(), SMTP_TIMEOUT_MS, 'SMTP verification')
        .then((r) => r)
        .catch((err) => ({ ok: false, reason: 'timeout', error: err.message })),
      getQueueStats().catch((err) => ({
        completed: 0,
        failed: 0,
        pending: 0,
        active: 0,
        redis: 'unavailable',
        error: err.message,
      })),
    ]);

    const smtpOk = Boolean(smtpResult?.ok);
    const duration = Date.now() - start;

    if (duration > HEALTH_TIMEOUT_MS) {
      return res.status(503).json({
        status: 'degraded',
        message: 'Health check exceeded timeout',
        duration_ms: duration,
        db: dbStatus,
        smtp: smtpOk ? 'connected' : 'not_configured',
        smtpDetails: smtpResult,
        emailQueue: queueStats,
        timestamp: new Date(),
      });
    }

    res.json({
      status: 'OK',
      duration_ms: duration,
      db: dbStatus,
      smtpConnected: smtpOk,
      smtp: smtpOk ? 'connected' : 'not_configured',
      smtpDetails: smtpResult,
      emailQueue: queueStats,
      timestamp: new Date(),
    });
  } catch (e) {
    logger.warn('Health check error', { error: e.message });
    res.status(500).json({
      status: 'error',
      error: e.message,
      duration_ms: Date.now() - start,
      timestamp: new Date(),
    });
  }
};

// Root endpoint for platform health checks and status pings
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'OK',
    name: 'Kraft Your Trip Backend API',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

app.get('/health', healthCheckHandler);
app.get('/api/health', healthCheckHandler);

// Error handling middleware
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  logger.error('API Error', { error: getPgErrorMessage(err), code: err.code, stack: err.stack, method: req.method, url: req.url });
  const status = err.status || (err.message === 'Not allowed by CORS' ? 403 : 500);
  const isProduction = process.env.NODE_ENV === 'production';
  const message = (isProduction && status === 500)
    ? 'Internal Server Error'
    : (err.message || 'Internal Server Error');

  res.status(status).json({
    error: message
  });
});

if (process.env.NODE_ENV !== 'test') {
  // Ensure schema columns exist
  Promise.all([
    query('ALTER TABLE packages ADD COLUMN IF NOT EXISTS weather_city VARCHAR(100)'),
    query("ALTER TABLE packages ADD COLUMN IF NOT EXISTS currency VARCHAR(3) NOT NULL DEFAULT 'INR'"),
    query('ALTER TABLE packages ADD COLUMN IF NOT EXISTS special_notes TEXT'),
    query('ALTER TABLE packages ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE'),
    query('ALTER TABLE packages ADD COLUMN IF NOT EXISTS days INTEGER'),
    query('ALTER TABLE packages ADD COLUMN IF NOT EXISTS nights INTEGER'),
  ]).catch(err => {
    logger.warn('Could not run startup package column migrations:', err.message);
  });

  // Schedule daily automatic database backup (retains latest 7 snapshots)
  const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const backupTimer = setInterval(() => {
    createDatabaseBackup({ source: 'Scheduled Daily Backup' })
      .then((res) => logger.info('Scheduled database backup completed', { filename: res.filename, sizeBytes: res.sizeBytes }))
      .catch((err) => logger.warn('Scheduled database backup failed', { error: err.message }));
  }, BACKUP_INTERVAL_MS);
  if (typeof backupTimer.unref === 'function') backupTimer.unref();

  app.listen(PORT, '0.0.0.0', () => {
    logger.info(`Server started on port ${PORT}`);
    console.log(`Server is running on port ${PORT}`);

    // Initialize SMTP transporter on startup (non-blocking, with timeout)
    createTransporter()
      .then(() => withTimeout(verifyConnection(), 2500, 'SMTP startup check'))
      .then((ok) => {
        if (ok) {
          logger.info('SMTP ready on startup');
        } else {
          logger.warn('SMTP not available on startup - emails will retry via queue');
        }
      })
      .catch((err) => {
        logger.warn('SMTP init skipped on startup', { error: err.message });
      });
  });
}

export default app;
