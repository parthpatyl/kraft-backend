# Testing Patterns

## Core Sections (Required)

### 1) Test Stack and Commands

- Primary test framework: `vitest` (`^3.0.0`, running `v3.2.7`)
- Assertion/mocking tools: Vitest `expect` / `vi.mock`, `supertest` (`^7.0.0`) for HTTP route testing
- Commands:

```bash
npm test                     # runs vitest run (all 21 test files)
npx vitest run tests/health.test.js   # run a single test file
# Coverage: [TODO] no coverage script configured in package.json
```

### 2) Test Layout

- Test file placement pattern: Centralized in `tests/` directory at repo root (`21` `*.test.js` files).
- Naming convention: `<domain-or-milestone>.test.js` (e.g., `auth.test.js`, `bookings.test.js`, `health.test.js`, `securityHardening.test.js`).
- Setup files and where they run: No global Vitest setup file (`[TODO]` if needed); `server.js` checks `process.env.NODE_ENV !== 'test'` to skip `app.listen()`, startup migrations, and backup timers when imported by Supertest suites.

### 3) Test Scope Matrix

| Scope | Covered? | Typical target | Notes |
|-------|----------|----------------|-------|
| Unit | Yes | Validation, email queue config, utils | `tests/validation.test.js`, `tests/emailQueueConfig.test.js` |
| Integration | Yes | Express routes + middleware via `supertest(app)` | `tests/health.test.js`, `tests/auth.test.js`, `tests/securityHardening.test.js`, `tests/packages.test.js` |
| E2E / Smoke | Partial | Requirement flows & Puppeteer browser script | `tests/e2e_r1_r10_requirements.test.js`, `browser-test.mjs` |

### 4) Mocking and Isolation Strategy

- Main mocking approach: `vi.mock(...)` at module level (e.g., mocking `../src/services/emailService.js` and `../src/services/emailQueue.js` in `tests/health.test.js`).
- Isolation guarantees: `server.js` exports `app` without binding a port under `NODE_ENV=test`, allowing parallel Supertest runs.
- Common failure mode in tests: Redis/Bull connection attempts in tests that do not mock `emailQueue.js` log `Bull Queue Error` / `Redis: getCompletedCount timed out` warnings before falling back cleanly.

### 5) Coverage and Quality Signals

- Coverage tool + threshold: `[TODO]` — not configured in `package.json`.
- Current reported coverage: `[TODO]` — latest verified `npm test` run passed `21` test files (`323` tests) in `15.91s`.
- Known gaps/flaky areas: Tests that hit unmocked Redis/Bull incur 2000ms timeout logs (`tests/securityHardening.test.js`).

### 6) Evidence

- `package.json`
- `server.js`
- `tests/health.test.js`
- `tests/securityHardening.test.js`
- `.github/workflows/deploy.yml`
