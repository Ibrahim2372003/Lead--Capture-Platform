# DESIGN.md

Written before most of the code (the data model, embed flow, and API
contracts below), kept accurate after. The architecture section was
expanded post-build to document what was actually implemented and
verified — nothing in it describes a capability that wasn't tested;
see EVIDENCE.md for the proof behind each claim.

## System components

```
Express app (src/server.js)
├── src/routes/auth.js          register/login, issues JWTs
├── src/routes/widgets.js        authenticated CRUD, tenant-isolated
├── src/routes/delivery.js        public config + versioned bundle
├── src/routes/submissions.js      public submission pipeline
├── src/routes/dashboard.js         authenticated stats/list, tenant-isolated
├── src/lib/auth.js                  bcrypt hashing, JWT sign/verify, requireAuth middleware
├── src/lib/validation.js             zod schemas — the input boundary
├── src/lib/geo.js                     provider-A/B fallback chain
├── src/lib/rateLimiter.js              per-IP (express-rate-limit) + hand-rolled per-widget
├── src/lib/jobs.js                      DB-backed queue: enqueue, worker loop, retry, alert
├── src/db.js                             SQLite connection + migration runner
└── src/migrations/001_init.sql             schema: tenants, widgets, submissions, jobs
```

`createApp({ db, jwtSecret, geoProviders })` is a factory, not a side
effect — every route module is a `create*Router(...)` function taking its
dependencies as arguments. That's what let 55 tests run against real
Express apps and a real (in-memory) SQLite database without a live server,
and what let geo providers be swapped for deterministic mocks in tests
while the production code path still makes real HTTP calls (see "Geo
enrichment" below).

## Request/data flow (submission — the path everything else supports)

```
Visitor's browser                 Express app                    SQLite            Worker (async)
      |                                |                            |                     |
      |--POST /submissions------------>|                            |                     |
      |   {widgetId, data, _hp}        |--validate (zod)----------->|                     |
      |                                |--look up widget----------->|                     |
      |                                |--honeypot check            |                     |
      |                                |--geo enrich (A -> B -> none)                     |
      |                                |--INSERT submission-------->|                     |
      |                                |--INSERT job (queued)------>|                     |
      |<--201 {id, status}-------------|                            |                     |
      |        (response sent — job has not run yet)                |                     |
      .                                                              |<--poll (queued)-----|
      .                                                              |                     |--run handler
      .                                                              |<--UPDATE done/failed|
```

The response leaves before the job runs — that gap is the entire point of
the background-job pattern, and it's why the job's own success or failure
can never change the `201` the visitor already received (verified live;
see EVIDENCE.md "Requirement 14").

## Authentication and tenant isolation

JWT (`jsonwebtoken`), signed with `JWT_SECRET`, payload `{ tenantId }`.
`requireAuth(secret)` middleware rejects a missing/malformed/invalid token
with `401` before any route logic runs. Passwords are hashed with
`bcryptjs` (10 rounds); login returns the identical `401` message for
"no such account" and "wrong password" — a different message for the
first would let a login form enumerate registered emails.

Tenant isolation is enforced **in every query**, not filtered after the
fact: `SELECT ... WHERE id = ? AND tenant_id = ?`, never a bare `WHERE id
= ?` followed by an ownership check on the result. A cross-tenant read,
update, or delete gets the identical `404` a nonexistent id would — not a
`403`, which would confirm the id exists at all. `submissions.tenant_id`
is denormalized (not always joined through `widgets`) specifically so the
dashboard's isolation filter and its aggregation queries can both index
directly on it.

## Public widget delivery

Two public, CORS-enabled, unauthenticated routes, deliberately cached
differently:
- `GET /widget.v1.js` — the bundle itself. `Cache-Control: max-age=31536000,
  immutable`. The version lives in the **URL**, not a query param or
  header — a future `widget.v2.js` is simply a new URL, so a browser
  holding a year-long cache of v1 is never asked to notice anything
  changed; a page just needs its `<script src>` updated to point at v2.
- `GET /widgets/:id/config` — one widget's title/fields/button text.
  `Cache-Control: max-age=60`. Short-lived on purpose: `PATCH /widgets/:id`
  bumps `version` and takes effect on every viewer within a minute, not a
  year.

A real bug was found here: the authenticated `/widgets` router was
originally mounted *before* the delivery router, and its blanket
`router.use(requireAuth(...))` intercepted every path starting with
`/widgets/`, including the public config route, before Express ever got
to try matching it against the delivery router's own definition. Fixed by
mounting the public delivery router first. Full story in BUILDLOG.md.

## Submission pipeline (in order)

1. **Validate** (zod) — malformed shape → `400` JSON, before touching the DB.
2. **Look up widget** — unknown id → `404`.
3. **Honeypot check** — a filled `_hp` field means a bot; the submission is
   still stored (status `spam`) and the response still looks like an
   ordinary `201` — a bot that gets a different response for being caught
   just learns to stop filling the honeypot.
4. **Geo enrich** — skipped entirely for spam (no reason to spend two HTTP
   calls enriching a row nobody will read). See "Geo enrichment" below.
5. **Store** — one `INSERT`, `tenant_id` denormalized in.
6. **Enqueue the notification job** — not awaited. This is also this
   project's background job (see below) — one mechanism satisfies both
   the "safe side effect" requirement and the "≥1 background job"
   requirement.
7. **Respond `201`** — before the job has run.

## Geo enrichment — fallback chain

`src/lib/geo.js` exports two **real** HTTP-calling functions
(`callProviderA` → ip-api.com, `callProviderB` → ipapi.co) and one pure
orchestrator (`enrichIp`) that tries A, falls back to B on any failure,
and degrades to `{country: null, city: null, provider: null}` if both
fail — never throws, a submission with no geo data is a successful,
degraded result, not an error.

**Honest limitation, stated plainly:** this sandbox's egress proxy blocks
both `ip-api.com` and `ipapi.co` (confirmed directly — the response
carries `x-deny-reason: host_not_allowed`, not assumed). So a real
provider was never observed answering successfully here. What *was*
verified for real:
- The fallback **logic** itself, via dependency injection — `enrichIp`
  accepts injected `providerA`/`providerB` functions, and the automated
  tests script every combination (A succeeds/B never called; A fails/B
  succeeds; both fail/degrades cleanly) deterministically, with real
  assertions, no live network involved.
- The **env-var toggle mechanism** (`GEO_PROVIDER_A_DOWN`,
  `GEO_PROVIDER_B_DOWN`) against the real running server, including a
  timing comparison that only makes sense if the toggle genuinely skips
  a real network attempt: default env (~205ms, two real blocked calls)
  → `A_DOWN=true` (~15ms steady-state, one real blocked call) →
  both down (~10ms, zero real calls). See EVIDENCE.md for the exact
  numbers and the reasoning.

## Background job system (DB-backed queue)

A `jobs` table plus a worker that polls it on its own schedule —
independent of any HTTP request. Chosen over an external queue service
(e.g. Inngest, used elsewhere in this program) because this capstone's
own `$0` stack table lists only Node/Express and SQLite/Postgres; the job
system is built from exactly those two things.

**Lifecycle:** `enqueueJob()` is one `INSERT`, status `queued`. The
worker's poll query (`SELECT ... WHERE status = 'queued' AND run_after <=
datetime('now')`) picks up due jobs, marks each `running`, calls its
registered handler.
- Success → `done`.
- Failure, attempts remaining → back to `queued`, with `run_after` pushed
  into the future by an exponential backoff (5s, 25s, 125s for attempts
  1/2/3) and `last_error` recorded.
- Failure, attempts exhausted → `failed`, and a structured
  `[JOB FAILURE ALERT]` line is logged — "someone must find out," done
  here as a loud console line rather than a real paging integration this
  brief doesn't ask for.

**Worker scheduling — a real bug found and fixed.** The first
implementation used `setInterval`, which schedules its next call on a
fixed clock regardless of whether the previous tick finished. A tick that
takes longer than the poll interval (a slow handler, or a batch of
several due jobs) can then overlap with the next tick: the first tick's
`SELECT` captured a batch of jobs as an in-memory snapshot before it
started working through them one at a time, and a second, overlapping
tick's own `SELECT` would find later jobs in that same batch still
`queued` (the first tick hadn't reached them yet) and start processing
them too — the same job's handler firing twice for one event. Fixed by
switching to a recursive `setTimeout`, which cannot schedule its next
tick until the current one has fully resolved, eliminating the overlap
window entirely.

This was proven, not just asserted: a regression test
(`test/workerConcurrency.test.js`) was run against the **old**
`setInterval` code first — it failed, with the exact symptom predicted
(`job 2's handler must have run exactly once, not 2 times`) — then the
fix was restored and the same test passed. Full transcript in
BUILDLOG.md.

## Rate limiting

Two independent limiters in front of `/submissions`, for two different
attack shapes:
- **Per-IP** (`express-rate-limit`) — a flood from one IP.
- **Per-widget** (hand-rolled, `src/lib/rateLimiter.js`) — a distributed
  flood (many IPs, one widget) that a per-IP limiter alone wouldn't
  catch. Keyed on `widgetId` instead of IP; takes an injectable clock so
  its window-expiry behavior is testable without a real `sleep()`.

Both return `429` with a clean JSON body, and both recover on their own —
verified live: a 6-request burst against a limit of 5 produced five
`201`s then one `429`; after the window elapsed, the next request
succeeded again (`201`), without a restart.

## Dashboard aggregation

Three real SQL aggregations, every one filtered by `tenant_id` at the
query level: a total count, a per-widget breakdown (`LEFT JOIN` so a
widget with zero submissions still appears at `count: 0`), and a
per-country breakdown. All three exclude `status = 'spam'` — a tenant's
dashboard should reflect real leads, not a bot's honeypot hits.

## CORS and error handling

`cors({ origin: true })` is applied only to the three public routes
(`/widgets/:id/config`, `/widget.v1.js`, `/submissions`) — it reflects
the caller's `Origin` header rather than a literal `*`, which is what
correctly answers a preflight from an arbitrary customer site. The
authenticated routes (`/auth`, `/widgets` management, `/dashboard`) carry
no CORS middleware at all, so a browser's default same-origin policy
applies to them — intentional, since they're not meant to be called from
an arbitrary embedded page.

Every error response from this API is JSON — including cases Express
doesn't hand you that for by default. A real bug was found here too: an
oversized payload correctly returned `413`, but with Express's default
HTML error page as the body, not JSON, because `express.json()`'s
body-parser throws *before* any route handler runs, and that throw
originally reached Express's own default error handler. Fixed with two
pieces of error-handling middleware: one that recognizes body-parser's
specific error shapes (`entity.too.large`, `entity.parse.failed`) and
answers them as clean JSON, and a final catch-all that converts any other
unexpected error to a JSON `500` rather than a leaked stack trace.

## Key trade-offs, stated plainly

- **SQLite, not Postgres+Docker.** Docker isn't available in the
  environment this was built in — checked directly (`docker: not
  found`), not assumed. SQLite is the brief's own explicitly-permitted
  "to start" option. The schema, indexes, and query patterns would carry
  over to Postgres with minimal changes (mostly `AUTOINCREMENT` →
  `SERIAL`/`IDENTITY` and `datetime('now')` → `now()`).
- **A hand-rolled job queue, not an external service.** See "Background
  job system" above — matched to the brief's own stack table rather than
  reusing a heavier tool this specific capstone doesn't call for.
- **Single-process worker.** The `setTimeout` fix guarantees no overlap
  *within* one worker. It does not make job-claiming safe across
  multiple worker processes (a real horizontally-scaled deployment would
  need an atomic claim, e.g. `UPDATE ... WHERE status='queued' AND id=?`
  checked by rows-affected). Out of scope here: this capstone runs one
  process.
- **`tenants.api_key` is stored in plaintext, not hashed or encrypted.**
  Disclosed rather than silently left, per the shared requirement that
  secrets be "encrypted if stored." Mitigating context, not an excuse:
  it is currently **vestigial** — issued at registration for a future
  machine-to-machine auth path, but `requireAuth` only ever checks JWTs;
  nothing in the running app trusts `api_key` for anything today. The
  correct fix (store a hash, look up by a non-secret prefix, compare the
  hash) is real auth-surface surgery, not a small patch, so it wasn't
  made during this audit pass per the explicit instruction not to make
  unnecessary implementation changes while auditing — flagged here as a
  genuine, specific gap for the next session instead of glossed over.

## Data model

**tenants** — `id, email (unique), password_hash, api_key (unique), created_at`
Auth is JWT (signed with `JWT_SECRET`), payload is `{ tenantId }`. `api_key` is
issued at registration but not currently used as an alternate auth scheme —
kept for a future machine-to-machine integration, not load-bearing today.

**widgets** — `id, tenant_id (FK), type, title, description, fields_json,
button_text, display_options_json, version, created_at, updated_at`
`fields_json` is an array of `{name, label, type, required}` — the form's
shape, owner-defined per widget. `version` increments on every `PATCH`; it's
the mechanism that lets the public config endpoint be cached at all (see
"embed flow" below) while still reflecting an edit quickly.
Index: `idx_widgets_tenant` on `tenant_id` — every widget query in this app
is scoped to a tenant.

**submissions** — `id, widget_id (FK), tenant_id (FK, denormalized),
data_json, ip, country, city, geo_provider, status ('stored'|'spam'),
created_at`
`tenant_id` is denormalized onto submissions rather than always joined
through `widgets` — the dashboard's tenant-isolation check and its
aggregation queries both filter directly on `submissions.tenant_id`, and
that's the column the index needs to be on for those to stay fast.
Indexes: `idx_submissions_tenant`, `idx_submissions_widget`,
`idx_submissions_created`.

**jobs** — `id, type, payload_json, status ('queued'|'running'|'done'|'failed'),
attempts, last_error, run_after, created_at, updated_at`
A hand-rolled queue table, not an external service — see README's "why not
Inngest" note. Index: `idx_jobs_status_run_after` on `(status, run_after)`,
which is exactly what the worker's poll query filters and sorts on.

## The embed flow

```
Owner: POST /widgets  ->  { embedSnippet: "<script src=.../widget.v1.js?id=42></script>" }
Owner pastes that one line into their site.

Visitor's browser loads the customer page:
  1. <script src="/widget.v1.js?id=42"> loads (cached forever — the URL is versioned)
  2. the script parses `?id=42` and its own origin from `document.currentScript.src`
  3. GET /widgets/42/config  (public, CORS, cached 60s)  -> renders the form
  4. visitor submits  ->  POST /submissions  { widgetId: 42, data: {...}, _hp: "" }
  5. response shown inline; no page navigation
```

The versioned-bundle / short-lived-config split is deliberate: the *code*
almost never changes and can be cached for a year (`widget.v1.js`,
`max-age=31536000, immutable`); the *data* (a widget's title, fields) can
change any time an owner edits it, so it's cached for 60 seconds, not a year.

## API contracts, by actor

| Actor | Path | Auth | Notes |
|---|---|---|---|
| Owner | `POST /auth/register`, `POST /auth/login` | none | issues a JWT |
| Owner | `POST/GET/PATCH/DELETE /widgets[/:id]` | JWT | tenant-isolated |
| Owner | `GET /dashboard/stats`, `GET /dashboard/submissions` | JWT | tenant-isolated, spam excluded |
| Customer site | `GET /widgets/:id/config`, `GET /widget.v1.js` | none, CORS | cached |
| Visitor | `POST /submissions` | none, CORS | rate-limited, honeypot-checked |

## One explicit non-goal

**Real email delivery is a non-goal for this build.** The notification job
logs to the console rather than calling a real transactional-email API —
matching the brief's own "Realistic scope" note that what's graded is the
side effect's *failure tolerance* (a broken notification must never block a
stored submission), not a real SMTP integration. Swapping the console.log
for a real provider call is a one-function change in
`src/server.js`'s `registerNotificationHandler` — the queue, retry, and
failure-alert plumbing around it doesn't need to change at all.
