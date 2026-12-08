import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { seed, DEMO_EMAIL, DEMO_PASSWORD } from "../seed.js";
import { request } from "./helpers.js";

test("seed(): idempotent, and uses the ids the landing page hardcodes", async () => {
  const db = openDb(":memory:");
  await seed(db);
  await seed(db);

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n, 1);
  assert.deepEqual(db.prepare("SELECT id FROM widgets ORDER BY id").all().map((row) => row.id), [1, 2]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'stored'").get().n, 11);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'spam'").get().n, 1);
  assert.equal(db.prepare("SELECT email FROM tenants WHERE id = 1").get().email, DEMO_EMAIL);
});

test("the demo credentials shown on the pages actually open the dashboard the visitor sees", async () => {
  const db = openDb(":memory:");
  await seed(db);
  const app = createApp({ db, jwtSecret: "test-secret" });

  const login = await request(app, "POST", "/auth/login", { body: { email: DEMO_EMAIL, password: DEMO_PASSWORD } });
  assert.equal(login.status, 200);

  const auth = { Authorization: `Bearer ${login.body.token}` };
  const stats = await request(app, "GET", "/dashboard/stats", { headers: auth });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.totalSubmissions, 11, "spam must not be counted");
  assert.equal(stats.body.byWidget.reduce((sum, row) => sum + row.count, 0), 11);
  assert.ok(stats.body.byCountry.length >= 5, "the demo should show several countries");
  assert.ok(stats.body.last7Days.length >= 5, "the demo should fill most of the 7-day strip");

  const leads = await request(app, "GET", "/dashboard/submissions?limit=50", { headers: auth });
  assert.equal(leads.status, 200);
  assert.equal(leads.body.length, 12, "11 leads plus the spam row");
  assert.ok(leads.body.some((lead) => lead.country === null), "one degraded-geo row is seeded on purpose");

  const widgets = await request(app, "GET", "/widgets", { headers: auth });
  assert.equal(widgets.body.length, 2);
  assert.match(widgets.body[0].embedSnippet, /^<script src="http:\/\/localhost:\d+\/widget\.v1\.js\?id=\d+"><\/script>$/);
});
