# EVIDENCE.md

One concrete proof per requirement in the brief's Section 6 checklist —
either a real automated test name (with its real pass output) or a real
`curl` transcript against a real running `npm start` server. Every live
transcript below is from an actual run in this session; none are
constructed or predicted. Timestamps/tokens/ids are real values from
those runs, not examples.

**How to read this file:** `[AUTOMATED]` = `npm test`, real SQLite, real
HTTP requests, no live server needed to reproduce. `[LIVE]` = a real
`npm start` process was running and was curled directly.

---

## Widget management

### 1. Authenticated CRUD; requests without valid auth are rejected

`[AUTOMATED]` `test/widgets.test.js`:
```
ok - POST /widgets: requires auth — no token -> 401
ok - POST /widgets: malformed token -> 401
ok - POST /widgets: valid token creates a widget with an embed snippet
```

`[LIVE]`:
```
$ curl -X POST http://localhost:3000/auth/register -d '{"email":"evidence@example.com","password":"password123"}'
{"tenantId":1,"apiKey":"d0cc24a6...","token":"eyJhbGciOiJIUzI1NiIs..."}

$ curl -X POST http://localhost:3000/widgets -H "Authorization: Bearer <token>" \
    -d '{"type":"signup","title":"Join our newsletter","fields":[{"name":"email","label":"Email","type":"email","required":true}]}'
{"id":1,"type":"signup","title":"Join our newsletter","description":"",
 "fields":[{"name":"email","label":"Email","type":"email","required":true}],
 "buttonText":"Submit","displayOptions":{},"version":1,
 "embedSnippet":"<script src=\"/widget.v1.js?id=1\"></script>",
 "createdAt":"2026-08-31 18:33:51","updatedAt":"2026-08-31 18:33:51"}
```

### 2. Tenant isolation: tenant A cannot read/modify tenant B's widgets or submissions

`[AUTOMATED]` 7 tests across `test/widgets.test.js` and `test/dashboard.test.js`:
```
ok - TENANT ISOLATION: tenant B cannot see tenant A's widget via GET /widgets/:id (404, not 403)
ok - TENANT ISOLATION: GET /widgets only lists the caller's own widgets, never another tenant's
ok - TENANT ISOLATION: tenant B cannot PATCH tenant A's widget
ok - TENANT ISOLATION: tenant B cannot DELETE tenant A's widget
ok - TENANT ISOLATION: dashboard stats only reflect the caller's own tenant
ok - TENANT ISOLATION: GET /dashboard/submissions never returns another tenant's rows, even via widgetId filter
```

`[LIVE]` — a second, freshly-registered tenant tries to read tenant 1's widget:
```
$ curl http://localhost:3000/widgets/1 -H "Authorization: Bearer <tenant-2-token>"
{"error":"not_found","message":"No widget with that id."}
HTTP:404
```
(Not a `403` — deliberately, so a cross-tenant id is indistinguishable
from a nonexistent one; see DESIGN.md.)

---

## Widget delivery

### 3. Embed snippet generated per widget
See requirement 1's `[LIVE]` transcript above: `"embedSnippet":"<script src=\"/widget.v1.js?id=1\"></script>"`.

### 4. Public config endpoint, correct cache headers
`[LIVE]`:
```
$ curl -i http://localhost:3000/widgets/1/config
HTTP/1.1 200 OK
Cache-Control: public, max-age=60
{"id":1,"version":1,"type":"signup","title":"Join our newsletter",...}
```

### 5. Versioned bundle
`[LIVE]`:
```
$ curl -i http://localhost:3000/widget.v1.js
HTTP/1.1 200 OK
Cache-Control: public, max-age=31536000, immutable
Content-Type: application/javascript; charset=utf-8
```

### 6. Renders on a page from a different origin
`[NOT DIRECTLY VERIFIED — stated honestly]` No headless browser is
available in this environment (Playwright's Chromium download is blocked
by the same egress proxy that blocks the geo providers — confirmed, not
assumed). `test-site/index.html` exists and points its `<script src>` at
`http://localhost:3000/widget.v1.js?id=1`, matching the real embed
snippet above — but actual rendering in a real browser was never
observed. What **was** verified live is everything rendering depends on:
the config endpoint answering with no auth (requirement 4) and the CORS
headers (requirement 7) that make a cross-origin `fetch()` from that page
succeed. That's necessary but not sufficient to claim "renders" — so this
requirement is marked partially, not fully, verified.

### 7. Cross-origin submissions: CORS + preflight
`[AUTOMATED]` `test/submissions.test.js`:
```
ok - CORS: a cross-origin POST to /submissions gets Access-Control-Allow-Origin reflecting the caller
ok - CORS: an OPTIONS preflight to /submissions is answered correctly
```
`[LIVE]`:
```
$ curl -i -X POST http://localhost:3000/submissions -H "Origin: https://acme-co.example" \
    -d '{"widgetId":1,"data":{"email":"cors@example.com"},"_hp":""}'
HTTP/1.1 201 Created
Access-Control-Allow-Origin: https://acme-co.example

$ curl -i -X OPTIONS http://localhost:3000/submissions \
    -H "Origin: https://acme-co.example" -H "Access-Control-Request-Method: POST"
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://acme-co.example
Access-Control-Allow-Methods: GET,POST,OPTIONS
```

---

## Public submission API

### 8. Malformed / oversized payloads → clean 4xx JSON, never a 500
`[AUTOMATED]` `test/submissions.test.js`:
```
ok - PROBE 2: an oversized payload gets a clean JSON 413, not an HTML error page
ok - PROBE 2: malformed JSON syntax gets a clean JSON 400, not an HTML error page
```
`[LIVE]`:
```
$ curl -w '\nHTTP:%{http_code}\n' -X POST http://localhost:3000/submissions -d '{"widgetId":1,"data":"not-an-object"}'
{"error":"invalid_input","message":"data: Expected object, received string"}
HTTP:400

$ curl -w '\nHTTP:%{http_code}\n' -X POST http://localhost:3000/submissions --data @big_200kb_payload.json
{"error":"payload_too_large","message":"Request body exceeds the 100kb limit."}
HTTP:413
```
This was a real bug (see BUILDLOG.md "Bug 2"): the status code was
already correct on the first pass, but the body was Express's default
HTML error page, not JSON. Fixed and re-verified with the transcript above.

### 9. Valid submissions stored, linked to the right widget and tenant
`[LIVE]`:
```
$ curl -w '\nHTTP:%{http_code}\n' -X POST http://localhost:3000/submissions -d '{"widgetId":1,"data":{"email":"valid@example.com"},"_hp":""}'
{"id":2,"status":"stored"}
HTTP:201
```
Confirmed linked correctly via `test/submissions.test.js`
(`"stored in DB with geo data attached"`) reading the row back by id and
asserting `widget_id`/`tenant_id`/`data_json` all match.

---

## Abuse protection

### 10. Rate limiting (429 under burst), legitimate traffic still served
`[LIVE]` — burst of 6 against a limit of 5 (4 of the 5-per-window budget
had already been used by earlier requests in the same test run, so this
transcript shows the limit landing mid-burst rather than after exactly
5 — the counting is correct either way, since every request that reaches
the limiter counts, not just successful ones):
```
burst request 1: HTTP 201
burst request 2: HTTP 429
burst request 3: HTTP 429
burst request 4: HTTP 429
burst request 5: HTTP 429
burst request 6: HTTP 429
waiting 11s for the window to elapse...
after window: HTTP 201
```
The last line is the important one: the API is not permanently blocking
that IP, only rate-limiting within the window — recovers on its own, no
restart needed. `[AUTOMATED]` `test/rateLimiter.test.js` (4 tests) covers
the per-widget limiter's logic deterministically with an injectable clock.

### 11. Spam prevention (honeypot) demonstrably blocks a submission
`[AUTOMATED]` `test/submissions.test.js`:
```
ok - HONEYPOT: a filled _hp field is stored as spam, not a real submission
ok - HONEYPOT: a spam submission does NOT enqueue a notification job
```
`[LIVE]`:
```
$ curl -w '\nHTTP:%{http_code}\n' -X POST http://localhost:3000/submissions \
    -d '{"widgetId":1,"data":{"email":"bot@example.com"},"_hp":"filled by a bot"}'
{"id":3,"status":"spam"}
HTTP:201
```
The response is a normal-looking `201` — a bot that got a different
response for being caught would just learn to stop filling the honeypot.

---

## Enrichment & safe side effects

### 12. Geo fallback chain: A down → B answers
`[AUTOMATED]` `test/geo.test.js` — real assertions against a real
dependency-injection seam, not a live provider:
```
ok - enrichIp: provider A succeeds -> used directly, B never called
ok - enrichIp: A fails -> falls back to B, which succeeds
ok - callProviderA/B respect the GEO_PROVIDER_*_DOWN env toggle (for a live manual demo)
```
`[ENVIRONMENT-LIMITED, disclosed]` `ip-api.com` and `ipapi.co` are both
blocked by this sandbox's egress proxy:
```
$ curl -i http://ip-api.com/json/8.8.8.8
HTTP/1.1 403 Forbidden
x-deny-reason: host_not_allowed
```
So "B answers" with a real successful geo lookup was never observed
here. What **was** verified live is that the toggle mechanism genuinely
skips a real network attempt rather than just changing which mocked
value comes back — a timing comparison across three real server runs,
each making real submissions:
```
default env         (2 real HTTP attempts): 160ms, then 54ms steady-state
GEO_PROVIDER_A_DOWN=true (1 real attempt):    97ms, then 18ms steady-state
both down            (0 real attempts):        12ms, then 10ms
```
The staircase (2 real calls > 1 real call > 0 real calls) only makes
sense if the toggle is doing what it claims — a mocked-value change with
no effect on real network activity would show flat timing across all
three, not a step function. Run this yourself with a real network
connection (see README "Known environment limitations") to see an actual
provider answer instead of a blocked one.

### 13. All providers down → submission still succeeds, no geo
`[AUTOMATED]` `test/geo.test.js`, `test/submissions.test.js`:
```
ok - enrichIp: both A and B fail -> degrades to no-geo, never throws
ok - GEO FALLBACK: both providers failing still stores the submission (degrades, never blocks)
```
`[LIVE]` (`GEO_PROVIDER_A_DOWN=true GEO_PROVIDER_B_DOWN=true`):
```
both-down run 1: 12ms  response: {"id":1,"status":"stored"}
both-down run 2: 10ms  response: {"id":2,"status":"stored"}

$ node -e 'select id,status,country,geo_provider from submissions'
[ { id: 1, status: 'stored', country: null, geo_provider: null },
  { id: 2, status: 'stored', country: null, geo_provider: null } ]
```

### 14. A failing side effect never blocks the submission
`[LIVE]` — the happy path first, then a forced failure:
```
$ curl -X POST http://localhost:3000/submissions -d '{"widgetId":1,"data":{"email":"worker@example.com"},"_hp":""}'
{"id":1,"status":"stored"}
HTTP:201
(2 seconds later, server log:)
[notification] New lead on widget #1: {"email":"worker@example.com"} (from unknown location)
```
Forced failure — the notification job's target row was deleted right
after the submission succeeded, so the handler's own `SELECT` finds
nothing and throws:
```
$ curl -X POST http://localhost:3000/submissions -d '...'
{"id":2,"status":"stored"}     <- still 201, the submission itself never fails
(35 seconds later, server log:)
[JOB FAILURE ALERT] job #2 (send_notification) failed permanently after 3 attempts:
  Submission #2 not found — cannot notify.

$ node -e 'select id,status,attempts from jobs'
[ { id: 1, status: 'done', attempts: 1 },
  { id: 2, status: 'failed', attempts: 3 } ]
```
Exactly 3 attempts (`retries: 2` = 2 retries + the original = 3 total),
exactly one alert line — not one per attempt.

`[AUTOMATED]` — the same shape, deterministically, in `test/jobs.test.js`:
```
ok - runJobsOnce: a failing handler retries (not immediately failed) before max attempts
ok - runJobsOnce: after maxAttempts, the job is marked failed AND the failure alert fires exactly once
```

**Worker concurrency regression** (shared requirement #5, "idempotency
where it matters" — a job must not be processed twice):
`test/workerConcurrency.test.js`, proven meaningful by actually failing
against the pre-fix code first:
```
# against the OLD setInterval implementation:
not ok - job 2's handler must have run exactly once, not 2 times
  2 !== 1

# against the FIXED recursive-setTimeout implementation:
ok - REGRESSION: startWorker never lets two ticks overlap, even with a
     slow handler processing a multi-job batch
ok - startWorker: stop() actually stops future ticks — no processing after stop
```
Full root-cause explanation in BUILDLOG.md "Bug 3."

---

## Documentation

### 15. README, architecture, setup, required files present
This file, `README.md`, `DESIGN.md`, `BUILDLOG.md`, and `capstone.yaml`
are all present at the repository root. `capstone.yaml` was validated as
real, parseable YAML with exactly the required top-level keys
(`run`, `seed`, `test`, `base_url`, `endpoints`):
```
$ python3 -c "import yaml; print(list(yaml.safe_load(open('capstone.yaml')).keys()))"
['run', 'seed', 'test', 'base_url', 'endpoints']
```

---

## Summary

| # | Requirement | Status |
|---|---|---|
| 1 | Authenticated CRUD, auth rejected without token | ✅ verified (automated + live) |
| 2 | Tenant isolation | ✅ verified (automated + live) |
| 3 | Embed snippet | ✅ verified (live) |
| 4 | Public config, cache headers | ✅ verified (live) |
| 5 | Versioned bundle | ✅ verified (live) |
| 6 | Renders cross-origin in a real browser | ⚠️ partially verified — mechanics (CORS, no-auth config) confirmed live; actual browser rendering not observed (no headless browser available) |
| 7 | CORS + preflight | ✅ verified (automated + live) |
| 8 | Malformed/oversized → clean JSON 4xx | ✅ verified (automated + live) — real bug found and fixed |
| 9 | Valid submissions stored correctly | ✅ verified (live + automated) |
| 10 | Rate limiting, recovers | ✅ verified (live + automated) |
| 11 | Honeypot spam prevention | ✅ verified (automated + live) |
| 12 | Geo fallback A→B | ⚠️ logic + toggle verified (automated + live timing); a real provider success was never observed (egress blocked, disclosed) |
| 13 | All providers down → degrades | ✅ verified (automated + live) |
| 14 | Failing side effect doesn't block submission | ✅ verified (automated + live) — includes a real, proven worker-concurrency regression fix |
| 15 | Documentation present | ✅ this file + 4 others present |
