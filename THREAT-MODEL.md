# Threat model: kraft-backend
<!-- threat-model-format: 1 -->

## System
Express + PostgreSQL (Neon / `pg`) REST API (`server.js`) serving the Kraft Your Trip customer storefront and agency admin dashboard.
Deployed as a Render web service (`render.yaml` / `PORT` 5000) behind reverse proxies (`trust proxy` = 1) with SMTP/Bull+Redis email queuing, Open-Meteo weather fetching, and ImageKit media uploads (assumed: production runs behind HTTPS TLS termination on Render).
Directory `tests/` and `scripts/` do not ship in production request paths; `db/backups/` stores local JSON snapshots.

## Principals
- P1 Unauthenticated internet client: anyone on the internet reaching public endpoints, customer storefront routes, or auth flows. Controls: request headers, Origin, query/path params, JSON bodies, multipart uploads (on routes without auth, if any). Trusted for: nothing.
- P2 Authenticated agency user (`sales`, `owner`, `operations`): signed-in staff holding a Bearer JWT issued by `/api/auth/*`. Controls: Bearer token, JSON bodies on permitted endpoints, uploaded image files. Trusted for: role-scoped read/write actions enforced server-side.
- P3 Authenticated administrator (`admin`): agency admin holding an `admin` Bearer JWT. Controls: user invites/roles/status, pricing, settings, navigation, approvals, DB backup snapshots. Trusted for: administrative portal actions (assumed: trusted operator, not malicious insider).
- P4 External upstream services (PostgreSQL/Neon, SMTP, Redis, ImageKit, Google OAuth, Open-Meteo): external backends/APIs. Controls: responses and tokens returned to backend. Trusted for: TLS-authenticated upstream responses (assumed).

## Assets
- A1 Customer & client PII and travel documents: client emails, phones, passport/visa metadata, emergency contacts, enquiry/booking details.
- A2 Agency financials & supplier pricing: booking amounts, net margins, `costPrice`, wallet balances, approval requests, backup snapshots (`db/backups/*.json`).
- A3 Authentication credentials & sessions: `users.password_hash`, `JWT_SECRET`, `user_sessions`, OTP/reset/invite tokens, ImageKit/SMTP/DB secrets.
- A4 Public catalog integrity & email/upload quota: published packages, navigation, testimonials, SMTP sending reputation, ImageKit storage.

## Wanted
- W1 Unauthenticated or low-privilege access to admin/staff endpoints, PII, financials, or DB backups (assumed). Where: S2, S3, S4, S5. Why: exposes customer PII, supplier margins, or full DB snapshots.
- W2 Authentication, session lifecycle, or RBAC bypass across password, Google SSO, OTP, invite, refresh, or password-reset flows (assumed). Where: S1, S2, S4. Why: allows account takeover or privilege escalation to `admin`.
- W3 SQL injection, unsafe dynamic query construction, or stored/reflected injection in Pug emails or redirect endpoints (assumed). Where: S2, S3, S6. Why: compromises database integrity or victim sessions/inboxes.
- W4 Unrestricted file upload, path traversal on backup downloads, or SSRF/outbound abuse via ImageKit/weather/email flows (assumed). Where: S5, S6. Why: enables arbitrary file download, storage abuse, or credential exposure.
- W5 Unauthenticated spam, resource exhaustion, or slot/state corruption on public inquiry/lead/testimonial forms (assumed). Where: S3. Why: corrupts booking inventory or abuses SMTP queue.

## Not wanted
<!-- Empty for initial draft; populate with owner-reviewed accepted risks after review. -->

## Validation
- V1 Every finding must name the attacker principal, concrete HTTP endpoint and inputs in shipping code (excluding `tests/` and `scripts/` unless shipped), missing or bypassed control, exact code path to the sink, and owner-observable impact.
- V2 Static unit/diff review is paired with `package.json` / `package-lock.json` OSV dependency and parser checks (`jsonwebtoken`, `multer`, `ws`, etc.); `npm test` (`vitest run`) runs only in a sandboxed offline environment.

## Surfaces
### S1 Authentication, sessions, and user administration
- paths: `routes/auth.js`, `routes/users.js`, `middleware/requireAuth.js`, `middleware/requireRole.js`, `middleware/permissions.js`, `src/utils/authSession.js`, `src/utils/authEmails.js`
- reached by: P1, P2, P3
- input: credentials, Google ID tokens, OTPs, invite/reset/verification tokens, Bearer JWTs, user role/status payloads
- invariants:
  - I1 Auth login/OTP/setup/register/reset endpoints enforce IP rate limiting. Enforced: `middleware/rateLimiter.js` `authLimiter`, `routes/auth.js`.
  - I2 `requireAuth` verifies JWT signature and, when `decoded.sid` is present, checks `user_sessions` (`revoked_at`, `expires_at`) and `users` (`is_active`, `status`). Enforced: `middleware/requireAuth.js` `requireAuth`.
  - I3 User management endpoints require `manage:users` permission. Enforced: `routes/users.js`, `middleware/requireRole.js` `requirePermission`.
  - I4 `POST /api/auth/admin-setup` blocks creation once an active admin exists. Enforced: `routes/auth.js` `getActiveAdminCount`.
- sinks: SQL queries, `bcrypt.hash`/`compare`, `jwt.verify`/`sign`, `user_sessions` table, outbound auth emails

### S2 Agency CMS, bookings, clients, approvals, and settings
- paths: `routes/bookings.js`, `routes/clients.js`, `routes/packages.js`, `routes/approvals.js`, `routes/settings.js`, `routes/corporatePackages.js`, `routes/corporateClients.js`, `routes/groupDepartures.js`, `routes/navigation.js`, `routes/testimonials.js`, `routes/specialityCategories.js`, `routes/notifications.js`, `routes/stats.js`, `routes/destinations.js`, `src/controllers/enquiryController.js`, `src/routes/enquiry.routes.js`
- reached by: P1, P2, P3
- input: JSON request bodies, route params (`:id`), query filters, Bearer JWTs
- invariants:
  - I5 Client CRUD, booking CRUD, and settings mutations require role permissions via `requirePermission`. Enforced: `routes/clients.js`, `routes/bookings.js`, `routes/settings.js`.
  - I6 `GET /api/packages` omits `costPrice` unless decoded user has `read:financials` / admin role. Enforced: `routes/packages.js` `mapPackageToFrontend`.
- sinks: parameterized and dynamic SQL queries (`db/index.js` `query`/`getClient`), state transitions on bookings/approvals/clients

### S3 Public inquiry, lead, and testimonial submissions & redirects
- paths: `src/routes/enquiry.routes.js`, `src/middlewares/enquiryValidation.js`, `src/controllers/enquiryController.js`, `routes/bookings.js`, `routes/corporateLeads.js`, `routes/testimonials.js`, `src/utils/validation.js`, `server.js`
- reached by: P1
- input: contact details (`name`, `email`, `phone`), `groupMembers`, itinerary notes, redirect `:id` params
- invariants:
  - I7 Public form submission routes (`/api/enquiries/submit`, `/api/bookings/inquiry`, `/api/corporate-leads`) apply `publicFormLimiter`. Enforced: `middleware/rateLimiter.js` `publicFormLimiter`.
  - I8 Redirect helpers strip non-alphanumeric characters before constructing redirect targets. Enforced: `server.js` `sanitizeRedirectId`.
- sinks: client auto-creation in DB, `enquiries`/`bookings`/`corporate_leads` inserts, Pug email rendering, HTTP `res.redirect`

### S4 Database backups and operational diagnostics
- paths: `routes/backups.js`, `src/services/backupService.js`, `server.js`, `db/**`
- reached by: P1 (health/root), P3 (backups)
- input: backup `:filename` param, query/startup environment
- invariants:
  - I9 All `/api/backups` endpoints require `write:settings` permission. Enforced: `routes/backups.js` `requirePermission`.
  - I10 Backup export excludes user `password_hash` and `user_sessions` tokens (`BACKUP_TABLES` selects non-secret user columns). Enforced: `src/services/backupService.js` `BACKUP_TABLES`.
- sinks: filesystem read/write in `db/backups/`, `res.download`, health endpoint error reporting

### S5 Media uploads and third-party integrations
- paths: `routes/upload.js`, `routes/weather.js`, `src/services/emailService.js`, `src/services/emailQueue.js`, `src/services/templates/**`, `src/config/email.config.js`
- reached by: P1, P2, P3
- input: multipart file uploads (`image`), `folder` query/body param, email template context data, Open-Meteo coordinates/cities
- invariants:
  - I11 `/api/upload` requires authentication via `requireAuth`, enforces 5 MB `multer` memory limit, and restricts uploads to raster image MIME types/extensions (rejecting SVG). Enforced: `server.js` line 176, `routes/upload.js` `fileFilter`/`upload`.
  - I12 `sanitizeFolder` strips `..` and non-`[a-zA-Z0-9/_-]` characters from upload folder paths. Enforced: `routes/upload.js` `sanitizeFolder`.
- sinks: ImageKit API uploads, SMTP transport & Pug template rendering, Bull/Redis queue, outbound Open-Meteo HTTP calls

## Global invariants
- G1 CORS restricts browser origins to `kraftyourtrip.com`, `*.vercel.app`, localhost, or configured env URLs (`server.js` `isOriginAllowed`); non-browser requests without an `Origin` header are permitted.
- G2 General `/api` traffic is bounded by `apiLimiter` (1000 requests / 15 min per IP; `server.js`, `middleware/rateLimiter.js`).
- G3 Security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`) are set on all Express responses (`server.js`).
