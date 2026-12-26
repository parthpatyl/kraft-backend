# Codebase Concerns

## Core Sections (Required)

### 1) Top Risks (Prioritized)

| Severity | Concern | Evidence | Impact | Suggested action |
|----------|---------|----------|--------|------------------|
| High | GoDaddy PaaS blocks outbound SMTP (465/587) and non-80/443 ports (like Redis 6379) | `src/services/emailService.js`, `src/services/emailQueue.js`, `.env.example` | SMTP/Redis fail if not using HTTPS APIs (`BREVO_API_KEY` / `RESEND_API_KEY`) or GoDaddy's local email gateway | Use HTTPS email APIs on port 443 or migrate to GoDaddy's `127.0.0.1:2525` gateway when ready |
| High | `puppeteer` (`^25.8.0`) is in `dependencies` instead of `devDependencies` | `package.json`, `browser-test.mjs` | Production `npm install` downloads headless Chromium, increasing deploy size/time | Move `puppeteer` to `devDependencies` when convenient |
| Medium | Ephemeral local backups (`db/backups/`) and logs (`logs/`) | `server.js` (lines 335–341), `src/utils/logger.js` | Files written to local disk are lost on PaaS container redeploys | Offload backups to object storage or rely on Neon snapshots |
| Medium | No linter/formatter configured | `.codebase-scan.txt` (`LINTING AND FORMATTING CONFIG`) | Style drift across `routes/` and `src/` | Add ESLint config + `npm run lint` |

### 2) Technical Debt

| Debt item | Why it exists | Where | Risk if ignored | Suggested fix |
|-----------|---------------|-------|-----------------|---------------|
| Hybrid `routes/` vs `src/` structure | Newer enquiry/service modules were built in `src/`, while legacy endpoints remain in `routes/` | `routes/*.js`, `src/` | Inconsistent layering and duplicate patterns | Gradually extract SQL/business logic from large `routes/*.js` files into `src/services/` |
| Large monolithic files | Business logic and SQL live inline in route handlers and DB bootstrap | `routes/bookings.js` (59.1KB), `routes/auth.js` (42.5KB), `db/index.js` (34.9KB) | Harder maintenance and higher merge-conflict risk | Split into controllers, repositories, and versioned SQL migrations |
| `TODO` / `FIXME` markers in production code | None detected by scan | `.codebase-scan.txt` | Low | Keep clean |

### 3) Security Concerns

| Risk | OWASP category | Evidence | Current mitigation | Gap |
|------|----------------|----------|--------------------|-----|
| Weak/missing `JWT_SECRET` fallback | A02 / A07 | `server.js` (lines 60–77) | Generates random 32-byte secret in `production` if missing | Random secret invalidates all tokens across restarts if `JWT_SECRET` env var is unset |
| Detailed threat surfaces | Multiple | `THREAT-MODEL.md` | Rate limiting, CORS whitelist, JWT/RBAC, Joi validation, security headers | See `THREAT-MODEL.md` for ongoing validation invariants |

### 4) Performance and Scaling Concerns

| Concern | Evidence | Current symptom | Scaling risk | Suggested improvement |
|---------|----------|-----------------|-------------|-----------------------|
| Process-local `MemoryCache` & `CircuitBreaker` | `src/utils/cache.js`, `src/utils/circuitBreaker.js` | Works on single node | Cache/breaker state diverges if scaled to multiple instances | Adopt shared store if multi-instance scaling is introduced |
| Non-blocking startup migrations | `server.js` (lines 322–332), `db/index.js` | Logs warnings on failure | Brief window where `app.listen` accepts traffic before `ALTER TABLE` finishes | Gate readiness or run migrations in release/CI step |

### 5) Fragile/High-Churn Areas

| Area | Why fragile | Churn signal (last 90 days) | Safe change strategy |
|------|-------------|-----------------------------|----------------------|
| `db/index.js` | Pool selection + inline auto-migrations | 20 commits (`.codebase-scan.txt`) | Test migrations against a Neon branch before merging |
| `routes/bookings.js` | Largest route file (59.1KB), handles slots & client linking | 16 commits | Add/run `tests/bookings.test.js` before/after every edit |
| `routes/auth.js` | Multi-mode auth (password, SSO, OTP, sessions) | 12 commits | Verify with `tests/auth.test.js` and `tests/securityHardening.test.js` |
| `routes/settings.js` | Single-row JSONB config + banner seeding | 12 commits | Verify with `tests/settings.test.js` |
| `src/controllers/enquiryController.js` | Enquiry lifecycle, guest counts, email queuing | 12 commits | Verify with `tests/corporateCurrencyAndEnquiry.test.js` |

### 6) `[ASK USER]` Questions

1. `[ASK USER]` Should `puppeteer` be moved from `dependencies` to `devDependencies` in a follow-up PR to speed up GoDaddy production installs?
2. `[ASK USER]` Are `BREVO_API_KEY` or `RESEND_API_KEY` used in production (port 443), or do you plan to switch `emailService.js` to GoDaddy's `127.0.0.1:2525` gateway?

### 7) Evidence

- `.codebase-scan.txt` (HIGH-CHURN FILES, CODE METRICS, LINTING AND FORMATTING CONFIG)
- `package.json`
- `server.js`
- `db/index.js`
- `THREAT-MODEL.md`
