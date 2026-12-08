# Lead Capture Platform

FlyRank Backend Track — Live Capstone

An embeddable widget & lead-capture platform: an owner signs up, creates
a widget (a signup/CTA/popover form), gets a one-line embed snippet, and
pastes it into any website — a completely different origin than this
API. A visitor who fills it out gets stored as a lead, enriched with
geo data from a fallback provider chain, checked for spam via a
honeypot, rate-limited against abuse, and (asynchronously, off the
request path) queued for a notification.

**Live demo:** <https://lead-capture-platform-exyn.onrender.com>. The landing page has a
real widget on it: submit it and the lead appears in the dashboard at `/dashboard.html`,
which signs itself in as the seeded demo tenant. Nothing to install, nothing to sign up
for. On the free plan the first request can take about 15 s while the instance wakes.

## Key features

- **Multi-tenant auth** — JWT-based, bcrypt-hashed passwords, every
  widget/submission/dashboard query isolated by `tenant_id` at the SQL
  level, not filtered after the fact.
- **Embeddable widget** — a single `<script>` tag, a versioned bundle
  (cached a year), and a short-lived config endpoint (cached 60s) so an
  edit reaches live pages quickly without ever needing cache-busting
  logic in the browser.
- **Public submission pipeline** — validated, honeypot-checked,
  geo-enriched (provider A → B → none, real HTTP-calling code with a
  dependency-injection seam for deterministic tests), rate-limited
  (per-IP and per-widget), and every error response is clean JSON, never
  an HTML stack trace.
- **A real background job system** — a DB-backed queue (no external
  service), a worker polling on its own schedule, exponential-backoff
  retries, and a structured failure alert once retries are exhausted.
  The submission response is sent before the job ever runs.
- **A real dashboard** — tenant-isolated SQL aggregations (totals,
  per-widget, per-country), spam excluded from every number.

## Architecture / stack

Node.js (ESM) + Express + `node:sqlite` (built into Node 22.13+, no
install needed) + `bcryptjs` + `jsonwebtoken` + `zod` + `cors` +
`express-rate-limit`. See **DESIGN.md** for the full architecture —
components, request/data flow, every subsystem's design, and the
trade-offs made along the way. See **BUILDLOG.md** for the chronological
build story, including three real bugs found by actually running this
(not by reading the code) and how each was fixed and re-verified. See
**EVIDENCE.md** for one concrete proof — a test name and its real
output, or a real curl transcript — per requirement in the brief.

## Setup

**Prerequisites:** Node.js ≥ 22.13.0 (`node:sqlite`, unflagged from 22.13). No Docker, no
external services, no API keys required to run the whole thing locally.

```bash
npm install
```

## Environment variables

The app reads the process environment, and it has sane defaults for local
development, so it runs with none of these set. `.env.example` documents
every variable, but the app does not load a `.env` file by itself: either
export the values, or start it with Node's own flag:
`node --env-file=.env src/server.js`.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | no | `3000` | HTTP port |
| `JWT_SECRET` | recommended | `dev-secret-change-me` | signs auth tokens — set a real secret before deploying anywhere |
| `GEO_PROVIDER_A_URL` | no | `http://ip-api.com/json/` | first geo provider |
| `GEO_PROVIDER_B_URL` | no | `https://ipapi.co` | fallback geo provider |
| `GEO_PROVIDER_A_DOWN` | no | `false` | force provider A to fail — for a live demo of the fallback chain |
| `GEO_PROVIDER_B_DOWN` | no | `false` | force provider B to fail too — for a live demo of full degradation |
| `JOB_POLL_INTERVAL_MS` | no | `1000` | how often the worker checks for due jobs |
| `JOB_MAX_ATTEMPTS` | no | `3` | attempts before a job is marked `failed` and alerted on |
| `RATE_LIMIT_WINDOW_MS` | no | `10000` | rate-limit window |
| `RATE_LIMIT_MAX_PER_IP` | no | `5` | requests per IP per window on `/submissions` |

## Database setup / migrations

No separate migration command — `src/db.js` applies
`src/migrations/001_init.sql` (idempotent, `CREATE TABLE IF NOT EXISTS`)
every time the app opens the database, including on first run. The
database file (`lead_capture.db`) is created automatically; it's
gitignored, same as any local dev database.

## Seed data

```bash
npm run seed
```

Delete-first (same idempotency discipline as every seed script in this
program) — running it twice leaves exactly one demo tenant, two widgets
and 12 submissions (11 real + 1 spam), not doubled. Ids are written
explicitly (tenant 1, widgets 1 and 2) because the landing page embeds
widget 1 with a literal script tag. Prints the demo login and the demo
page URLs:
```
Login:     demo@example.com / password123
Landing:   /
Dashboard: /dashboard.html
Embed:     <script src="/widget.v1.js?id=1"></script>
```

## Run it

```bash
npm start
```

Starts the Express server **and** the background worker (recursive
`setTimeout`, polling every `JOB_POLL_INTERVAL_MS`) in the same process
— one command, matching `capstone.yaml`'s `run:` field.

Try the embed for real: open `test-site/index.html` (a stand-in for a
completely different website) — it points its `<script>` tag at
`http://localhost:3000/widget.v1.js?id=1`, which only works at all
because of the CORS headers this API sends.

## Demo pages

The API ships with two plain HTML pages, served by the same Express app
(no framework, no build step, no separate origin):

| URL | What it is |
|---|---|
| `/` | Landing page: what the product does, and a real widget embedded on the page — submit it and the lead is stored |
| `/dashboard.html` | Signs in with the seeded demo account on load, then shows totals, leads per widget, per country, the last 7 days, the embed snippet, and the leads table |

Demo login: `demo@example.com` / `password123`. Nothing to sign up for.
`public/app.js` holds the only real client logic worth testing (HTML
escaping, UTC date formatting, bar scaling) and is imported directly by
`test/ui.test.js`.

## Run the tests

```bash
npm test
```

73 tests, real SQLite (in-memory per test file), real HTTP requests
against real Express app instances (`node:test` + native `fetch`, no
mocking framework) — see BUILDLOG.md for what each stage's tests
actually caught. CI runs the same command on every push and pull request
(`.github/workflows/ci.yml`).

## Live-verification probes (manual, against a real running server)

These are the six acceptance probes from the brief, run for real — not
simulated — against `npm start`. Full transcripts with real
request/response pairs, timings, and log lines are in **EVIDENCE.md**;
this is the short version.

```bash
# 1. register, create a widget, capture the id and JWT
curl -s -X POST http://localhost:3000/auth/register -H "Content-Type: application/json" \
  -d '{"email":"you@example.com","password":"password123"}'
curl -s -X POST http://localhost:3000/widgets -H "Content-Type: application/json" \
  -H "Authorization: Bearer <TOKEN>" \
  -d '{"type":"signup","title":"Test","fields":[{"name":"email","label":"Email","type":"email","required":true}]}'

# 2. a valid cross-origin submission
curl -s -X POST http://localhost:3000/submissions -H "Content-Type: application/json" \
  -d '{"widgetId":1,"data":{"email":"lead@example.com"},"_hp":""}'

# 3. malformed / oversized -> clean 4xx JSON, never a 500
curl -s -w '\n%{http_code}\n' -X POST http://localhost:3000/submissions -H "Content-Type: application/json" -d '{"widgetId":1,"data":"not-an-object"}'

# 4. burst past the rate limit, then wait for the window and try again
for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:3000/submissions \
  -H "Content-Type: application/json" -d "{\"widgetId\":1,\"data\":{\"email\":\"b$i@x.com\"},\"_hp\":\"\"}"; done

# 5. force a provider down, watch the fallback / degrade behavior
GEO_PROVIDER_A_DOWN=true npm start

# 6. honeypot — fill _hp, submission is stored as spam but the response looks ordinary
curl -s -X POST http://localhost:3000/submissions -H "Content-Type: application/json" \
  -d '{"widgetId":1,"data":{"email":"bot@x.com"},"_hp":"a bot filled this"}'
```

## Deploying

This app needs two things a serverless platform does not provide: a
**writable disk** (it keeps SQLite beside its own source, see
`src/db.js`) and a **long-lived process** (the job worker in
`src/lib/jobs.js` polls on its own timer). On Vercel the filesystem is
read-only outside `/tmp` and every request gets its own short-lived
instance, so the function never boots — which is exactly what the old
`lead-capture-platform-ten.vercel.app` deployment does (HTTP 500,
`FUNCTION_INVOCATION_FAILED`). Moving the database into `/tmp` would not
fix it either: every instance would get its own copy and the dashboard
would show different numbers depending on which one answered.

`render.yaml` in the repo root is a Render Blueprint that runs it the way
it needs to run, on the free plan, with no card:

| Setting | Value |
|---|---|
| Runtime | Node (`NODE_VERSION=22.23.5` — `node:sqlite` is unflagged from 22.13) |
| Build | `npm ci` |
| Start | `npm run seed-if-empty && npm start` |
| Plan | free |
| Health check | `/health` |

`seed-if-empty` writes the demo tenant, two widgets and eleven leads into
a database that has never been seeded, and does nothing to a database
that has. Free instances have an ephemeral disk, so the demo data is
written again after a restart or redeploy, while the leads a visitor
submitted during that instance's life are left alone.

To deploy: in the Render dashboard, **New → Blueprint**, pick this
repository, and apply. `JWT_SECRET` is generated by Render. Any host that
runs a normal Node process (Render, Fly, Railway, a VPS) works the same
way with those three settings; only the free-tier disk is ephemeral, so
for leads that survive a restart point `DB_PATH` at persistent storage or
move to a hosted Postgres.

## Known implementation gaps (not environment-related)

- **`tenants.api_key` is stored in plaintext**, not hashed. It's
  currently vestigial — issued at registration for a possible future
  machine-to-machine auth path, but nothing in the running app actually
  authenticates with it today (JWT, bcrypt-hashed passwords, is the sole
  real auth mechanism, and that part is hashed correctly). Flagged
  explicitly rather than fixed during the final audit pass, since the
  correct fix is real auth-surface work (hash it, look up by a
  non-secret prefix, compare the hash), not a small patch — see
  DESIGN.md's trade-offs section for the full reasoning.

## Known environment limitations (stated plainly, not glossed over)

- **No Docker available** in the environment this was built in
  (`docker: not found`, checked directly) — SQLite was used instead of
  Postgres, the brief's own permitted "to start" option.
- **`ip-api.com` and `ipapi.co` are both blocked** by this sandbox's
  egress proxy (confirmed via `x-deny-reason: host_not_allowed` in the
  actual response headers). The real HTTP-calling provider code ships
  and runs in production; a live successful provider response was never
  observed in this environment. The fallback *logic* is proven with
  real, deterministic dependency-injected tests; the *toggle mechanism*
  (`GEO_PROVIDER_A_DOWN`) was proven against the real running server via
  a timing comparison (see EVIDENCE.md). Run it with a real network
  connection to see an actual provider answer.
- **No headless browser available** (Playwright's Chromium download is
  blocked by the same proxy). The widget's actual rendering in a real
  browser was not observed directly — the CORS headers and public config
  endpoint it depends on were verified for real with `curl`, which is
  what determines whether a browser *would* be able to load it, but
  isn't the same as watching it happen.

## Project structure

```
src/
  server.js              app factory + real startup (listen + worker)
  db.js                    SQLite connection + migration runner
  migrations/001_init.sql    schema
  lib/
    auth.js                  bcrypt + JWT + requireAuth middleware
    validation.js              zod schemas
    geo.js                      provider fallback chain
    rateLimiter.js                per-IP + per-widget limiters
    jobs.js                        DB-backed queue + worker
  routes/
    auth.js, widgets.js, delivery.js, submissions.js, dashboard.js
public/widget.v1.js       the embeddable bundle (vanilla JS, no build step)
public/index.html          the landing page, with a real widget on it
public/dashboard.html      the demo dashboard (logs in as the demo tenant)
public/app.js, styles.css    shared client helpers and the stylesheet
test-site/index.html      a stand-in "customer website," different origin
test/                     73 tests
seed.js                   demo data (idempotent)
DESIGN.md / BUILDLOG.md / EVIDENCE.md / capstone.yaml
```

## API overview

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/register`, `/auth/login` | — | issues a JWT |
| POST/GET/PATCH/DELETE | `/widgets[/:id]` | JWT | tenant-isolated |
| GET | `/widgets/:id/config` | — (CORS) | cached 60s |
| GET | `/widget.v1.js` | — (CORS) | cached 1 year |
| POST | `/submissions` | — (CORS, rate-limited) | the public pipeline |
| GET | `/dashboard/stats`, `/dashboard/submissions` | JWT | tenant-isolated |
