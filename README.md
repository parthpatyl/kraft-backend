# Kraft Your Trip — Backend API (`kraft-backend`)

Express + PostgreSQL REST API powering the **Kraft Your Trip** customer storefront and agency admin dashboard.

## Quick Start

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, JWT_SECRET, ImageKit, and email settings
npm run dev            # starts nodemon on server.js (default port 3000)
```

## Key Scripts

| Script | Command | Purpose |
|---|---|---|
| `npm run dev` | `nodemon server.js` | Local development with auto-reload |
| `npm run build` | `echo build` | Build step for PaaS deploy contract |
| `npm start` | `node server.js` | Production server (`0.0.0.0:$PORT`) |
| `npm test` | `vitest run` | Run Vitest + Supertest suite |
| `npm run migrate` | `node db/migrate.js` | Run database migrations |
| `npm run seed` | `node db/seed.js` | Seed database |

## Deployment (GoDaddy Node.js Hosting)

Pushes to `main` trigger [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which:
1. Installs dependencies (`npm ci`), runs `npm run build`, and runs `npm test` (`NODE_ENV=test`).
2. Packages `deploy.zip` (excluding `node_modules/`, `.git/`, `.env`, `logs/`, `assets/`).
3. Uploads to GoDaddy Preview via `godaddy/cli/action@action-v1` (`gddy hosting source upload`) and promotes to Production (`gddy hosting deployment publish`).

Required GitHub Secrets: `GODADDY_TOKEN`, `GODADDY_APP_ID`.

## Documentation

Full repository documentation (generated via `acquire-codebase-knowledge`):

- [Technology Stack](docs/codebase/STACK.md) — Runtime, dependencies, toolchain, and environment configuration
- [Codebase Structure](docs/codebase/STRUCTURE.md) — Directory layout, entry points, and module boundaries
- [Architecture](docs/codebase/ARCHITECTURE.md) — Request lifecycle, layering, caching/circuit-breaker patterns, and risks
- [Coding Conventions](docs/codebase/CONVENTIONS.md) — Naming, ESM imports, error handling, logging, and testing norms
- [External Integrations](docs/codebase/INTEGRATIONS.md) — PostgreSQL/Neon, ImageKit, Email/SMTP/HTTPS, Redis/Bull, Open-Meteo
- [Testing Patterns](docs/codebase/TESTING.md) — Vitest + Supertest setup, mocking strategy, and suite scope
- [Codebase Concerns](docs/codebase/CONCERNS.md) — Prioritized risks, technical debt, high-churn files, and open questions
- [Threat Model](THREAT-MODEL.md) — Security principals, assets, attack surfaces, and validation invariants
