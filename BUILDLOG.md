# BUILDLOG.md

An honest, chronological account of how this was built, including where
the first pass was wrong and what actually caught it. Every bug below
was found by running real code against a real database and/or a real
running server — not by re-reading the source and spotting it.

## Environment check, before writing any code

- `docker`, `docker-compose`: not found. Postgres-via-Docker (the brief's
  primary DB recommendation) was not available; SQLite (`node:sqlite`,
  built into Node 22.5+, confirmed working) was used instead — the
  brief's own explicitly-permitted "to start" option.
- `ip-api.com` and `ipapi.co`: both blocked by this sandbox's egress
  proxy. Confirmed directly — `curl -i` on both returns
  `x-deny-reason: host_not_allowed`, not a timeout or a real API error.
  Real HTTP-calling code for both providers was still written (it's what
  ships); a dependency-injection seam (`enrichIp({providerA, providerB})`)
  is what made the fallback *logic* testable without live network.
- `npm install`: worked (registry access available this session).
- `npx playwright install chromium` was not attempted for this project —
  no PDF/screenshot rendering step exists here, so it was never needed.

## Build order and what each stage's real testing caught

1. **Schema + migration** (`src/db.js`, `001_init.sql`) — verified by
   opening a real in-memory DB and listing `sqlite_master` tables.
2. **Auth** (`bcryptjs`, `jsonwebtoken`) — both packages' real exports
   were inspected before writing code against them
   (`bcryptjs`'s functions live on `.default`, not the top-level module —
   would have been a `TypeError: bcrypt.hash is not a function` in
   production if assumed instead of checked).
3. **Geo fallback chain** — written with real HTTP-calling providers and
   an injectable seam from the start; 5 tests written and passed against
   mocked providers before any live-server work began.
4. **Job queue** (`src/lib/jobs.js`) — 6 tests covering enqueue, success,
   retry-with-backoff, exhausted-retries-triggers-alert-exactly-once, an
   unregistered job type failing cleanly (not crashing the worker), and
   multi-job-batch ordering. All passed on the first real run.
5. **Rate limiter** — the per-widget limiter is hand-rolled (not from
   `express-rate-limit`, which only keys by IP) with an injectable clock;
   4 tests, passed on first run.
6. **Routes** (auth, widgets, delivery, submissions, dashboard) — written
   against confirmed real package APIs throughout.

## Bug 1 — the public config endpoint required auth (it should never have)

**Found by:** curling the real running server, not by a unit test.
`GET /widgets/1/config` returned `401 Unauthorized`.

**Root cause:** `app.use("/widgets", createWidgetsRouter(...))` was
mounted *before* the delivery router. The widgets router's blanket
`router.use(requireAuth(...))` runs on **every** request whose path
starts with `/widgets/`, regardless of whether it matches one of that
router's own defined routes — so `/widgets/1/config` hit that
`requireAuth` middleware and got rejected before Express ever tried
matching it against the delivery router's `GET /widgets/:id/config`
definition, which was mounted later.

**Fix:** reordered the mounts — the public delivery router first, the
authenticated widgets router second. Verified two ways: the automated
suite gained `test/delivery.test.js` (4 new tests, including one that
explicitly asserts `GET /widgets` — the management list — still returns
`401` with no token, so the fix didn't accidentally make management
public too), and the real running server was curled again:
`GET /widgets/1/config` with no `Authorization` header → `200`.

## Bug 2 — oversized/malformed payloads returned the right status code, wrong body

**Found by:** sending a real 200KB JSON body to the real running server
and reading the raw response — Probe 2 in the brief explicitly asks for
"clean 4xx JSON errors, never a 500," and while the status code (`413`)
was already correct, the body was Express's default HTML error page.

**Root cause:** `express.json()`'s body-parser throws before any route
handler runs when a payload exceeds its `limit` or isn't valid JSON, and
that throw reached Express's own default (HTML) error handler.

**Fix:** added error-handling middleware recognizing the two specific
body-parser error shapes (`entity.too.large` → `413` JSON,
`entity.parse.failed` → `400` JSON), plus a final catch-all converting
any other unexpected error to a JSON `500`. Verified live: the same
200KB payload now returns `{"error":"payload_too_large",...}` at `413`;
a syntactically broken JSON body returns `{"error":"invalid_json",...}`
at `400`. Two new automated tests cover both cases.

## Bug 3 — the worker could double-process a job under load (the important one)

**Found by:** reasoning about `setInterval`'s actual scheduling
guarantees (or lack of them) while reviewing the job queue against the
brief's shared requirement #5, "idempotency where it matters" — not by
a test failing first. This one was caught by inspection, then *proven*
with a real regression test, not the other way around.

**Root cause:** `setInterval(fn, intervalMs)` schedules its next call on
a fixed clock regardless of whether the previous call's callback has
finished. `runJobsOnce()` grabs a whole batch of due jobs as one
in-memory snapshot (`SELECT ... WHERE status='queued'`), then works
through them one at a time, marking each `running` right before calling
its handler. If a handler is slow enough that `intervalMs` elapses
before the batch finishes, `setInterval` fires a second tick anyway.
That second tick's own `SELECT` finds the *later* jobs in the first
tick's batch still `queued` (the first tick hasn't reached them yet) and
starts processing them too — the same job's handler running twice for
one event. A job whose real-world effect isn't idempotent (a real email
API, unlike this project's `console.log` stand-in) would fire twice for
one submission.

**The regression test was deliberately proven meaningful, not just
written and trusted:**
1. `test/workerConcurrency.test.js` was written: 4 jobs, a handler with
   an artificial 120ms delay, `intervalMs: 40` (far shorter than the
   handler), run against the real `startWorker()` for real wall-clock
   time, asserting every job's handler ran exactly once.
2. The fix was **temporarily reverted** to the original `setInterval`
   code and the test was run against it. It failed, with the predicted
   symptom: `job 2's handler must have run exactly once, not 2 times —
   2 !== 1`.
3. The fix was restored (recursive `setTimeout` — the next tick isn't
   scheduled until the current one has fully resolved, so two ticks can
   never be in flight at once) and the test was run again. It passed.

**Fix verified three ways:** the regression test (above, both failing
and passing states observed), the full automated suite (55/55 after the
fix), and the real running server — the happy-path notification and the
exactly-3-attempts-then-one-alert failure path were both re-run live
after the fix and produced identical results to before it (see
EVIDENCE.md, requirements 3 and 14).

## What AI (this conversation) got wrong along the way

- Assumed `bcryptjs`'s functions were on the top-level module export;
  the real package puts them on `.default`. Caught by checking the real
  import before writing `src/lib/auth.js`, not after.
- Mounted the delivery router after the widgets router without
  considering that `router.use()` intercepts by path prefix regardless
  of whether a specific route matches — Bug 1 above. Not caught until a
  real curl against the real server.
- Didn't initially consider that Express's body-parser errors bypass
  route-level error handling entirely — Bug 2 above. Not caught until a
  real oversized payload was actually sent.
- The worker concurrency bug (Bug 3) is the one genuine case of catching
  something by reasoning about the code rather than by a test failing
  first — flagged here rather than left implied, since the other two
  bugs were both found by live testing, and it would be dishonest to
  suggest all three were found the same way.

## Test count, current

55 automated tests (`npm test`), all passing, spanning: auth (6), widget
CRUD + tenant isolation (10), delivery/public config (5), submissions +
honeypot + geo fallback + CORS + payload errors (12), dashboard + tenant
isolation (5), geo fallback chain in isolation (5), job queue (6), rate
limiter (4), worker concurrency regression (2).

Live-server verification (curl against a real running process, not
mocked) is tracked separately in EVIDENCE.md — the two are kept visibly
distinct throughout that file, per the brief's own instruction not to
claim something works from a mock alone when a live check was possible.
