import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { request } from "./helpers.js";

const SAMPLE_WIDGET = {
  type: "signup",
  title: "Newsletter",
  fields: [{ name: "email", label: "Email", type: "email", required: true }],
};

async function mockGeoOk() {
  return { country: "United States", city: "Springfield" };
}

function freshApp() {
  const db = openDb(":memory:");
  const app = createApp({ db, jwtSecret: "test-secret", geoProviders: { providerA: mockGeoOk } });
  return { db, app };
}

async function registerAndCreateWidget(app, email) {
  const reg = await request(app, "POST", "/auth/register", { body: { email, password: "password123" } });
  const token = reg.body.token;
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: { Authorization: `Bearer ${token}` } });
  return { token, widgetId: created.body.id };
}

test("GET /dashboard/stats: requires auth", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/dashboard/stats");
  assert.equal(res.status, 401);
});

test("GET /dashboard/stats: counts real submissions, excludes spam", async () => {
  const { app } = freshApp();
  const { token, widgetId } = await registerAndCreateWidget(app, "owner@example.com");

  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "a@x.com" }, _hp: "" } });
  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "b@x.com" }, _hp: "" } });
  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "bot@x.com" }, _hp: "spam!" } });

  const stats = await request(app, "GET", "/dashboard/stats", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(stats.body.totalSubmissions, 2, "spam must not count toward totalSubmissions");
  assert.equal(stats.body.byCountry[0].country, "United States");
  assert.equal(stats.body.byCountry[0].count, 2);
});

test("TENANT ISOLATION: dashboard stats only reflect the caller's own tenant", async () => {
  const { app } = freshApp();
  const a = await registerAndCreateWidget(app, "a@example.com");
  const b = await registerAndCreateWidget(app, "b@example.com");

  await request(app, "POST", "/submissions", { body: { widgetId: a.widgetId, data: { email: "x@x.com" }, _hp: "" } });
  await request(app, "POST", "/submissions", { body: { widgetId: a.widgetId, data: { email: "y@x.com" }, _hp: "" } });
  await request(app, "POST", "/submissions", { body: { widgetId: b.widgetId, data: { email: "z@x.com" }, _hp: "" } });

  const aStats = await request(app, "GET", "/dashboard/stats", { headers: { Authorization: `Bearer ${a.token}` } });
  const bStats = await request(app, "GET", "/dashboard/stats", { headers: { Authorization: `Bearer ${b.token}` } });

  assert.equal(aStats.body.totalSubmissions, 2);
  assert.equal(bStats.body.totalSubmissions, 1, "tenant B must never see tenant A's submission count");
});

test("TENANT ISOLATION: GET /dashboard/submissions never returns another tenant's rows, even via widgetId filter", async () => {
  const { app } = freshApp();
  const a = await registerAndCreateWidget(app, "a@example.com");
  const b = await registerAndCreateWidget(app, "b@example.com");

  await request(app, "POST", "/submissions", { body: { widgetId: a.widgetId, data: { email: "x@x.com" }, _hp: "" } });

  // B tries to read A's widget's submissions by guessing the widgetId.
  const bAttempt = await request(app, "GET", `/dashboard/submissions?widgetId=${a.widgetId}`, {
    headers: { Authorization: `Bearer ${b.token}` },
  });
  assert.equal(bAttempt.body.length, 0, "filtering by another tenant's widgetId must return nothing, not their data");
});

test("GET /dashboard/submissions: returns the actual submitted data", async () => {
  const { app } = freshApp();
  const { token, widgetId } = await registerAndCreateWidget(app, "owner@example.com");
  await request(app, "POST", "/submissions", { body: { widgetId, data: { email: "lead@example.com" }, _hp: "" } });

  const res = await request(app, "GET", "/dashboard/submissions", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].data.email, "lead@example.com");
  assert.equal(res.body[0].status, "stored");
});
