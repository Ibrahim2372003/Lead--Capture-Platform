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

function freshApp() {
  const db = openDb(":memory:");
  return { db, app: createApp({ db, jwtSecret: "test-secret" }) };
}

test("GET /widgets/:id/config: works with NO Authorization header — this is a public endpoint", async () => {
  // Regression test for a real bug: mounting the authenticated
  // /widgets router before the delivery router made its blanket
  // requireAuth() intercept this route too (Express matches .use() by
  // prefix, and both routers define paths under /widgets/*), so the
  // embed script could never actually load a widget's config in a
  // browser. Found by curling the real running server, not by this
  // test — this test exists because that gap was real.
  const { app } = freshApp();
  const reg = await request(app, "POST", "/auth/register", { body: { email: "owner@example.com", password: "password123" } });
  const created = await request(app, "POST", "/widgets", {
    body: SAMPLE_WIDGET,
    headers: { Authorization: `Bearer ${reg.body.token}` },
  });

  const res = await request(app, "GET", `/widgets/${created.body.id}/config`); // deliberately no auth header
  assert.equal(res.status, 200);
  assert.equal(res.body.title, "Join our newsletter");
});

test("GET /widgets/:id/config: sets a short-lived Cache-Control header", async () => {
  const { app } = freshApp();
  const reg = await request(app, "POST", "/auth/register", { body: { email: "owner@example.com", password: "password123" } });
  const created = await request(app, "POST", "/widgets", {
    body: SAMPLE_WIDGET,
    headers: { Authorization: `Bearer ${reg.body.token}` },
  });

  const res = await request(app, "GET", `/widgets/${created.body.id}/config`);
  assert.match(res.headers.get("cache-control"), /max-age=60/);
});

test("GET /widgets/:id/config: unknown id -> 404", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/widgets/999999/config");
  assert.equal(res.status, 404);
});

test("the authenticated /widgets routes still correctly require auth after the reordering fix", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/widgets"); // no auth header
  assert.equal(res.status, 401, "the fix for the config-route bug must not have accidentally made widget management public too");
});

test("GET /widget.v1.js: served with a long, immutable Cache-Control header", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/widget.v1.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /max-age=31536000/);
  assert.match(res.headers.get("cache-control"), /immutable/);
});
