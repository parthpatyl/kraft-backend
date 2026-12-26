# Architecture

## Core Sections (Required)

### 1) Architectural Style

- Primary style: Modular Express REST API with a hybrid route-handler (`routes/`) and controller-service (`src/`) architecture.
- Why this classification: Core resources (`packages`, `bookings`, `clients`, `auth`, etc.) place route handling and SQL queries directly in `routes/*.js`, while newer features (`enquiries`, `emailService`, `backupService`) separate `src/routes/`, `src/controllers/`, `src/middlewares/`, and `src/services/`.
- Primary constraints:
  - Single-instance Node.js PaaS deployment (in-memory `MemoryCache` and `CircuitBreaker` state are process-local).
  - External PostgreSQL (Neon WebSocket over 443 or `pg` TCP) and optional Redis/SMTP availability.

### 2) System Flow

```text
HTTP Request -> CORS + Compression + Observability + RateLimiter -> Router (/api/*) -> Auth/RBAC Middleware -> Route/Controller -> db/index.js (PostgreSQL) or src/services/* -> JSON Response
```

1. `server.js` applies `trust proxy`, `compression`, `requestObservability`, security headers, dynamic `cors`, `/api` `apiLimiter`, and `express.json()`.
2. Requests match mounted routers under `/api/*` (`server.js` lines 173–197).
3. Protected routes run `requireAuth` / `requireRole` / `permissions` middleware.
4. Handlers validate inputs (e.g., `joi` or `src/utils/validation.js`) and query PostgreSQL via `query()` in `db/index.js` or enqueue jobs via `src/services/emailQueue.js`.
5. Unhandled errors fall through to the global Express error middleware in `server.js` (lines 305–319).

### 3) Layer/Module Responsibilities

| Layer or module | Owns | Must not own | Evidence |
|-----------------|------|--------------|----------|
| `server.js` | App bootstrap, middleware pipeline, CORS, `/health`, startup DB/SMTP checks | Business logic or SQL schema definitions | `server.js` |
| `routes/*.js` | Endpoint handlers, input validation, SQL queries, response mapping | Global server config | `routes/packages.js`, `routes/bookings.js` |
| `src/controllers/` & `src/services/` | Enquiry orchestration, Pug email rendering, Bull queue, DB backup snapshots | Express app startup | `src/controllers/enquiryController.js`, `src/services/` |
| `db/index.js` | Pool selection (Neon WS vs `pg`), `query()`, startup auto-migrations | HTTP request handling | `db/index.js` |
| `src/utils/` | Logging, LRU TTL cache, 3-state circuit breaker, timeouts, pagination | Route definitions | `src/utils/cache.js`, `src/utils/circuitBreaker.js` |

### 4) Reused Patterns

| Pattern | Where found | Why it exists |
|---------|-------------|---------------|
| Singleton Pool & Auto-Migration | `db/index.js` | Shares one PostgreSQL pool and runs idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE` on startup |
| Bounded In-Memory LRU TTL Cache | `src/utils/cache.js` | Reduces DB/API load on single-node hosting without requiring Redis |
| 3-State Circuit Breaker | `src/utils/circuitBreaker.js` | Protects external HTTP calls (Brevo, Resend, Open-Meteo, Google JWKS) from cascading failures |
| Timeout Wrapper | `src/utils/withTimeout.js` | Bounds health-check DB/SMTP/Redis probes in `server.js` |

### 5) Known Architectural Risks

- Startup schema migrations run asynchronously (`db/index.js` and `server.js` lines 322–332) without blocking `app.listen()`, so early requests right after boot could race unmigrated columns if schema changed.
- In-memory `MemoryCache` and `CircuitBreaker` state will not share across horizontally scaled instances.
- Daily backup `setInterval` (`server.js` lines 335–341) writes snapshots to `db/backups/`, which is ephemeral on container-based PaaS restarts.

### 6) Evidence

- `server.js`
- `db/index.js`
- `src/utils/cache.js`
- `src/utils/circuitBreaker.js`
- `src/controllers/enquiryController.js`
