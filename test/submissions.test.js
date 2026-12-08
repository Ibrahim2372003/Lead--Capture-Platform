import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { request } from "./helpers.js";

const SAMPLE_WIDGET = {
  type: "signup",
  title: "Join our newsletter",
  fields: [{ name: "email", label: "Email", type: "email", required: true }],
};

async function setupTenantAndWidget(app) {
  const reg = await request(app, "POST", "/auth/register", { body: { email: "owner@example.com", password: "password123" } });
  const token = reg.body.token;
  const created = await request(app, "POST", "/widgets", {
    body: SAMPLE_WIDGET,
    headers: { Authorization: `Bearer ${token}` },
  });
  return { token, widgetId: created.body.id };
}

async function mockGeoOk() {
  return { country: "United States", city: "Springfield" };
}

function freshApp(geoProviders = { providerA: mockGeoOk }) {
  const db = openDb(":memory:");
  const app = createApp({ db, jwtSecret: "test-secret", geoProviders });
  return { db, app };
}

test("POST /submissions: valid submission -> 201, stored in DB with geo data attached", async () => {
  const { app, db } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  const res = await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "lead@example.com" }, _hp: "" } });
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "stored");

  const row = db.prepare("SELECT * FROM submissions WHERE id = ?").get(res.body.id);
  assert.equal(row.status, "stored");
  assert.equal(row.country, "United States");
  assert.deepEqual(JSON.parse(row.data_json), { email: "lead@example.com" });
});

test("POST /submissions: unknown widgetId -> 404, nothing stored", async () => {
  const { app, db } = freshApp();
  const res = await request(app, "POST", "/submissions", { body: { widgetId: 999999, data: { email: "x@example.com" }, _hp: "" } });
  assert.equal(res.status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) as c FROM submissions").get().c, 0);
});

test("POST /submissions: malformed body -> 400, not a 500", async () => {
  const { app } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);
  const res = await request(app, "POST", "/submissions", { body: { widgetId, data: "not-an-object", _hp: "" } });
  assert.equal(res.status, 400);
});

test("HONEYPOT: a filled _hp field is stored as spam, not a real submission", async () => {
  const { app, db } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  const res = await request(app, "POST", "/submissions", {
    body: { widgetId, data: { email: "bot@example.com" }, _hp: "I am a bot filling every field" },
  });

  // The response deliberately looks like an ordinary success — a bot
  // must not be able to tell it was caught.
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "spam");

  const row = db.prepare("SELECT status FROM submissions WHERE id = ?").get(res.body.id);
  assert.equal(row.status, "spam");
});

test("HONEYPOT: a spam submission does NOT enqueue a notification job", async () => {
  const { app, db } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "bot@example.com" }, _hp: "bot filled this" } });

  const jobCount = db.prepare("SELECT COUNT(*) as c FROM jobs").get().c;
  assert.equal(jobCount, 0, "spam must never trigger the notification job");
});

test("a real submission DOES enqueue exactly one notification job", async () => {
  const { app, db } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "real@example.com" }, _hp: "" } });

  const jobs = db.prepare("SELECT * FROM jobs").all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].type, "send_notification");
  assert.equal(jobs[0].status, "queued");
});

test("GEO FALLBACK: provider A failing falls back to provider B for a real submission", async () => {
  const db = openDb(":memory:");
  const app = createApp({
    db,
    jwtSecret: "test-secret",
    geoProviders: {
      providerA: async () => {
        throw new Error("A is down");
      },
      providerB: async () => ({ country: "Canada", city: "Toronto" }),
    },
  });
  const { widgetId } = await setupTenantAndWidget(app);

  const res = await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "x@example.com" }, _hp: "" } });
  const row = db.prepare("SELECT * FROM submissions WHERE id = ?").get(res.body.id);
  assert.equal(row.country, "Canada");
  assert.equal(row.geo_provider, "B");
});

test("GEO FALLBACK: both providers failing still stores the submission (degrades, never blocks)", async () => {
  const db = openDb(":memory:");
  const app = createApp({
    db,
    jwtSecret: "test-secret",
    geoProviders: {
      providerA: async () => {
        throw new Error("A is down");
      },
      providerB: async () => {
        throw new Error("B is down too");
      },
    },
  });
  const { widgetId } = await setupTenantAndWidget(app);

  const res = await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "x@example.com" }, _hp: "" } });
  assert.equal(res.status, 201, "the submission must still succeed even with no geo data available");
  const row = db.prepare("SELECT * FROM submissions WHERE id = ?").get(res.body.id);
  assert.equal(row.country, null);
});

test("CORS: a cross-origin POST to /submissions gets Access-Control-Allow-Origin reflecting the caller", async () => {
  const { app } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  const res = await request(app, "POST", "/submissions", {
    body: { widgetId, data: { email: "x@example.com" }, _hp: "" },
    headers: { Origin: "https://some-customer-site.example" },
  });
  assert.equal(res.headers.get("access-control-allow-origin"), "https://some-customer-site.example");
});

test("CORS: an OPTIONS preflight to /submissions is answered correctly", async () => {
  const { app } = freshApp();
  const res = await request(app, "OPTIONS", "/submissions", {
    headers: {
      Origin: "https://some-customer-site.example",
      "Access-Control-Request-Method": "POST",
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://some-customer-site.example");
});

test("PROBE 2: an oversized payload gets a clean JSON 413, not an HTML error page", async () => {
  const { app } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  const bigPayload = { widgetId, data: { email: "x".repeat(200000) }, _hp: "" };
  const res = await request(app, "POST", "/submissions", { body: bigPayload });

  assert.equal(res.status, 413);
  assert.equal(res.body.error, "payload_too_large", "body must be clean JSON, not Express's default HTML error page");
});

test("PROBE 2: malformed JSON syntax gets a clean JSON 400, not an HTML error page", async () => {
  const { app } = freshApp();
  const res = await new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const { port } = server.address();
      fetch(`http://localhost:${port}/submissions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not valid json at all",
      })
        .then(async (r) => {
          const body = await r.json().catch(() => null);
          server.close();
          resolve({ status: r.status, body });
        })
        .catch(reject);
    });
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "invalid_json");
});

test("REGRESSION: behind one proxy, each visitor gets its own rate-limit bucket (trust proxy)", async () => {
  const { app } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  // Six different visitors, six different IPs, all arriving through the
  // proxy — none of them should be throttled. Before `trust proxy`, all
  // six shared the proxy's single bucket (default 5/10s) and the sixth
  // got a 429 even though it was a first-time visitor.
  const statuses = [];
  for (let i = 1; i <= 6; i += 1) {
    const res = await request(app, "POST", "/submissions", {
      body: { widgetId, data: { email: `lead${i}@example.com` }, _hp: "" },
      headers: { "X-Forwarded-For": `41.33.2.${i}` },
    });
    statuses.push(res.status);
  }

  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 201]);
});

test("a spoofed first X-Forwarded-For entry does not change the recorded client IP", async () => {
  const { app, db } = freshApp();
  const { widgetId } = await setupTenantAndWidget(app);

  // The proxy appends the address it actually saw; a client that sets its
  // own header only prepends to the list. Taking the FIRST entry (the old
  // getClientIp) meant recording whatever the caller claimed.
  await request(app, "POST", "/submissions", {
    body: { widgetId, data: { email: "spoof@example.com" }, _hp: "" },
    headers: { "X-Forwarded-For": "1.2.3.4, 41.33.9.9" },
  });

  const row = db.prepare("SELECT ip FROM submissions WHERE data_json LIKE '%spoof%'").get();
  assert.equal(row.ip, "41.33.9.9");
});
