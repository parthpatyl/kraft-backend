# Technology Stack

## Core Sections (Required)

### 1) Runtime Summary

| Area | Value | Evidence |
|------|-------|----------|
| Primary language | JavaScript (ESM, `"type": "module"`) | `package.json` |
| Runtime + version | Node.js `>=20` | `package.json` (`engines.node`) |
| Package manager | `npm` (`package-lock.json`, lockfileVersion 3) | `package-lock.json`, `.npmrc` |
| Module/build system | Native Node ESM; no-op build (`echo build`) | `package.json` |

### 2) Production Frameworks and Dependencies

| Dependency | Version | Role in system | Evidence |
|------------|---------|----------------|----------|
| `express` | `^4.21.2` | HTTP server, routing, middleware | `package.json`, `server.js` |
| `pg` | `^8.13.1` | PostgreSQL connection pool | `package.json`, `db/index.js` |
| `@neondatabase/serverless` | `^1.2.2` | Neon WebSocket PostgreSQL pool (port 443) | `package.json`, `db/index.js` |
| `jsonwebtoken` | `^9.0.3` | Bearer JWT auth verification/signing | `package.json`, `middleware/requireAuth.js` |
| `bcryptjs` | `^3.0.3` | Password hashing | `package.json` |
| `joi` | `^17.13.0` | Request schema validation | `package.json` |
| `multer` | `^2.2.0` | Multipart image upload handling | `package.json`, `routes/upload.js` |
| `@imagekit/nodejs` | `^7.15.0` | ImageKit media upload & CDN delivery | `package.json`, `routes/upload.js` |
| `nodemailer` | `^9.0.1` | SMTP email transport | `package.json`, `src/services/emailService.js` |
| `bull` / `ioredis` | `^4.12.0` / `^5.4.0` | Redis-backed email job queue | `package.json`, `src/services/emailQueue.js` |
| `pug` | `^3.0.3` | HTML email template rendering | `package.json`, `src/services/templates/` |
| `winston` | `^3.14.0` | Structured JSON file & console logging | `package.json`, `src/utils/logger.js` |
| `compression` | `^1.8.2` | Gzip/Brotli HTTP response compression | `package.json`, `server.js` |
| `express-rate-limit` | `^8.6.2` | API rate limiting | `package.json`, `middleware/rateLimiter.js` |
| `cors` | `^2.8.5` | Dynamic origin whitelist CORS policy | `package.json`, `server.js` |

### 3) Development Toolchain

| Tool | Purpose | Evidence |
|------|---------|----------|
| `vitest` | Unit and integration test runner (`^3.0.0`) | `package.json`, `tests/` |
| `supertest` | HTTP endpoint testing (`^7.0.0`) | `package.json`, `tests/health.test.js` |
| `nodemon` | Local dev file-watching server (`^3.1.9`) | `package.json` |
| `puppeteer` | Headless browser smoke script (`browser-test.mjs`) — listed in `dependencies` | `package.json`, `browser-test.mjs` |

### 4) Key Commands

```bash
npm ci
npm run build
npm test
npm start
# Lint: [TODO] no linter configured in package.json
```

### 5) Environment and Config

- Config sources: `.env` (loaded via `dotenv.config` in `server.js` and `db/index.js`), `.env.example`, `.npmrc`
- Required env vars: `DATABASE_URL` (or `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`), `JWT_SECRET`, `PORT` (fallback `3000`), `APP_URL`, `ADMIN_URL`, `IMAGEKIT_PUBLIC_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT`, `GOOGLE_SMTP_*` / `BREVO_API_KEY` / `RESEND_API_KEY`, `REDIS_HOST`, `REDIS_PORT`
- Deployment/runtime constraints: Binds `0.0.0.0:$PORT`; deployed via GitHub Actions to GoDaddy Node.js Hosting (`.github/workflows/deploy.yml`).

### 6) Evidence

- `package.json`
- `package-lock.json`
- `.env.example`
- `.npmrc`
- `.github/workflows/deploy.yml`
