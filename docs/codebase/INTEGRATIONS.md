# External Integrations

## Core Sections (Required)

### 1) Integration Inventory

| System | Type (API/DB/Queue/etc) | Purpose | Auth model | Criticality | Evidence |
|--------|-------------------------|---------|------------|-------------|----------|
| PostgreSQL / Neon | Database | Primary relational & JSONB data store | `DATABASE_URL` / `DB_*` env vars | High | `db/index.js`, `.env.example` |
| ImageKit | Media CDN / API | Image upload, optimization, and CDN delivery | `IMAGEKIT_PUBLIC_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT` | Medium | `routes/upload.js`, `.env.example` |
| SMTP / Brevo / Resend | Email Transport | Transactional enquiry & auth emails | `GOOGLE_SMTP_*` or `BREVO_API_KEY` / `RESEND_API_KEY` | Medium | `src/services/emailService.js`, `.env.example` |
| Redis (via `bull` / `ioredis`) | Message Queue | Async email job queuing & retries | `REDIS_HOST`, `REDIS_PORT` | Low–Med (degrades gracefully) | `src/services/emailQueue.js`, `server.js` |
| Open-Meteo | Public REST API | Weather archive data cached in `settings` | None (public API) | Low | `routes/weather.js`, `AGENTS.md` |
| Google OAuth / JWKS | Identity API | Admin/staff Google SSO token verification | Google ID token verification | Medium | `routes/auth.js`, `src/utils/circuitBreaker.js` |

### 2) Data Stores

| Store | Role | Access layer | Key risk | Evidence |
|-------|------|--------------|----------|----------|
| PostgreSQL (`pg` / `@neondatabase/serverless`) | Primary database (`packages`, `clients`, `bookings`, `enquiries`, `users`, `settings`, etc.) | `db/index.js` (`query`, `getClient`) | Raw TCP port 5432 is blocked on hosts allowing only 80/443; Neon WebSocket (443) avoids this when `neon.tech` is used | `db/index.js` |
| Redis (`ioredis` / `bull`) | Email background job queue | `src/services/emailQueue.js` | Unavailable in hosts without Redis; health check catches and reports `redis: 'unavailable'` | `server.js`, `tests/securityHardening.test.js` |
| In-Memory `MemoryCache` | Process-local TTL LRU cache | `src/utils/cache.js` | Not shared across multiple instances; resets on restart | `src/utils/cache.js` |

### 3) Secrets and Credentials Handling

- Credential sources: Environment variables (`process.env`), loaded locally from `.env` via `dotenv` (`.env` is gitignored and excluded from deployment archives).
- Hardcoding checks: No production secrets hardcoded; `server.js` warns or generates a temporary random `JWT_SECRET` in production if missing/weak.
- Rotation or lifecycle notes: `[TODO]` — no automated secret rotation documented.

### 4) Reliability and Failure Behavior

- Retry/backoff behavior: Email queue supports `MAX_RETRIES` and `RETRY_DELAY_MS` (`.env.example`).
- Timeout policy: Global API request timeout (`API_REQUEST_TIMEOUT_MS`, default `30_000` ms) in `server.js`; health check timeouts (`HEALTH_CHECK_TIMEOUT_MS`, `SMTP_HEALTH_CHECK_TIMEOUT_MS`, `DB_HEALTH_CHECK_TIMEOUT_MS`); DB connection/statement timeouts in `db/index.js`.
- Circuit-breaker or fallback behavior: `CircuitBreaker` (`src/utils/circuitBreaker.js`) wraps external calls (Resend, Brevo, Open-Meteo, Google JWKS) with 5-failure threshold and 30s cooldown.

### 5) Observability for Integrations

- Logging around external calls: `winston` logs DB/SMTP/queue warnings and API errors (`server.js`, `src/utils/logger.js`).
- Metrics/tracing coverage: `requestObservability` middleware tracks request correlation IDs and rolling P95 latency (`server.js`); `/health` and `/api/health` expose DB, SMTP, and Redis queue status.
- Missing visibility gaps: No external APM, Prometheus metrics endpoint, or centralized log shipping configured.

### 6) Evidence

- `db/index.js`
- `server.js`
- `src/utils/circuitBreaker.js`
- `src/utils/cache.js`
- `.env.example`
