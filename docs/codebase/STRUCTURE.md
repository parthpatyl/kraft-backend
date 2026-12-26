# Codebase Structure

## Core Sections (Required)

### 1) Top-Level Map

| Path | Purpose | Evidence |
|------|---------|----------|
| `server.js` | Express app setup, middleware, route mounting, health check, startup | `server.js` |
| `routes/` | Domain REST API route handlers (20 route modules) | `routes/*.js` |
| `middleware/` | Auth, RBAC, permissions, rate limiting, observability, notifications | `middleware/*.js` |
| `src/` | Newer layered modules: `config/`, `controllers/`, `middlewares/`, `routes/`, `services/`, `utils/` | `src/` |
| `db/` | PostgreSQL pool, auto-migrations, `schema.sql`, `migrations/`, `backups/`, seeders | `db/index.js`, `db/schema.sql` |
| `data/` | Static fallback/seed data (`defaultNavigation.js`) | `data/defaultNavigation.js` |
| `scripts/` | Operational and verification CLI scripts (backups, seeding, email test) | `scripts/*.js`, `scripts/*.mjs` |
| `tests/` | Vitest + Supertest test suites (21 test files) | `tests/*.test.js` |
| `.github/workflows/` | Automated CI/CD deployment workflow to GoDaddy PaaS | `.github/workflows/deploy.yml` |
| `logs/` | Winston `combined.log` and `error.log` output (gitignored) | `src/utils/logger.js`, `.gitignore` |
| `assets/` | Local upload/static asset directory (gitignored) | `server.js`, `.gitignore` |

### 2) Entry Points

- Main runtime entry: `server.js` (`package.json` `"main": "server.js"`, `"start": "node server.js"`).
- Secondary entry points: `db/migrate.js`, `db/seed.js`, `scripts/dbBackup.js`, `scripts/dbRestore.js`, `scripts/testEmail.js`, `browser-test.mjs`.
- How entry is selected: `scripts.start` in `package.json` runs `node server.js`; `server.js` skips `app.listen` and startup migrations when `NODE_ENV === 'test'`.

### 3) Module Boundaries

| Boundary | What belongs here | What must not be here |
|----------|-------------------|------------------------|
| `routes/` & `src/routes/` | HTTP route definitions, request parsing, response formatting | Direct DB pool creation or SMTP transport setup |
| `src/controllers/` | Request orchestration for structured modules (e.g., `enquiryController.js`) | Raw Express app initialization |
| `src/services/` | External integrations & background jobs (`emailService.js`, `emailQueue.js`, `backupService.js`) | HTTP `req`/`res` objects |
| `middleware/` | Cross-cutting auth, RBAC, rate limiting, observability | Domain-specific SQL queries |
| `db/` | Pool configuration, schema, SQL migrations, seeders | HTTP handlers |
| `src/utils/` | Shared helpers (`logger.js`, `cache.js`, `circuitBreaker.js`, `validation.js`, `withTimeout.js`) | Route registrations |

### 4) Naming and Organization Rules

- File naming pattern: Primarily `camelCase` (`groupDepartures.js`, `emailService.js`, `requireAuth.js`), with some `snake_case` scripts (`seed_production.mjs`, `cleanup_test_data.js`) and `dot.separated` files in `src/` (`enquiry.routes.js`, `email.config.js`).
- Directory organization pattern: Hybrid — legacy/core API modules live in root `routes/` and `middleware/`, while newer enquiry, service, and utility modules are organized by layer under `src/`.
- Import aliasing or path conventions: Standard relative ESM imports with explicit `.js` extensions; no path aliases configured.

### 5) Evidence

- `package.json`
- `server.js`
- `.gitignore`
- `src/controllers/enquiryController.js`
- `db/index.js`
