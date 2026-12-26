# Coding Conventions

## Core Sections (Required)

### 1) Naming Rules

| Item | Rule | Example | Evidence |
|------|------|---------|----------|
| Files | `camelCase` for routes/services/utils; `snake_case` in some scripts | `groupDepartures.js`, `emailService.js`, `seed_production.mjs` | `routes/`, `src/services/`, `scripts/` |
| Functions/methods | `camelCase` | `isOriginAllowed`, `createPool`, `getPgErrorMessage` | `server.js`, `db/index.js` |
| Classes | `PascalCase` | `MemoryCache`, `CircuitBreaker`, `CircuitBreakerOpenError` | `src/utils/cache.js`, `src/utils/circuitBreaker.js` |
| Constants/env vars | `UPPER_SNAKE_CASE` | `PORT`, `BACKUP_INTERVAL_MS`, `DATABASE_URL`, `JWT_SECRET` | `server.js`, `.env.example` |

### 2) Formatting and Linting

- Formatter: None configured (`[TODO]` if Prettier is desired).
- Linter: None configured (`[TODO]` — no `.eslintrc*` or `eslint` in `package.json`).
- Most relevant enforced rules: Manual consistency (2-space indentation, single quotes, semicolons, ESM `.js` extensions on relative imports).
- Run commands: None configured for lint/format.

### 3) Import and Module Conventions

- Import grouping/order: External packages first, then Node built-ins (`path`, `fs`, `crypto`, `url`), then local relative modules (`./routes/*`, `./src/*`).
- Alias vs relative import policy: Relative imports only with explicit `.js` extensions (required by Node ESM `"type": "module"`).
- Public exports/barrel policy: Named exports for utilities/helpers (`export const query`, `export class CircuitBreaker`); default exports for routers, `app`, and `logger`.

### 4) Error and Logging Conventions

- Error strategy by layer: Route/controller handlers catch errors and pass to `next(err)` or return `{ error: ... }` JSON; `server.js` global error middleware masks `500` details in `production` (`Internal Server Error`).
- Logging style and required context fields: `winston` JSON logger (`src/utils/logger.js`) writing to `logs/error.log` and `logs/combined.log` (plus colorized console in non-production) with structured metadata objects (`{ error, method, url, stack }`).
- Sensitive-data redaction rules: PII masking helpers (`maskEmail`, `maskPhone` in `src/controllers/enquiryController.js`) and `THREAT-MODEL.md` invariants prevent logging raw secrets/PII.

### 5) Testing Conventions

- Test file naming/location rule: `tests/<feature>.test.js` (21 files in `tests/`).
- Mocking strategy norm: `vi.mock(...)` for external services (SMTP, Bull/Redis queue, DB) paired with `supertest(app)` HTTP assertions.
- Coverage expectation: `[TODO]` — no coverage threshold configured in `package.json`.

### 6) Evidence

- `package.json`
- `server.js`
- `src/utils/logger.js`
- `src/controllers/enquiryController.js`
- `tests/health.test.js`
