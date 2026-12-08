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

async function registerTenant(app, email) {
  const res = await request(app, "POST", "/auth/register", { body: { email, password: "password123" } });
  return { tenantId: res.body.tenantId, token: res.body.token };
}

function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

function freshApp() {
  const db = openDb(":memory:");
  return { db, app: createApp({ db, jwtSecret: "test-secret" }) };
}

test("POST /widgets: requires auth — no token -> 401", async () => {
  const { app } = freshApp();
  const res = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET });
  assert.equal(res.status, 401);
});

test("POST /widgets: malformed token -> 401", async () => {
  const { app } = freshApp();
  const res = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader("garbage.not.a.jwt") });
  assert.equal(res.status, 401);
});

test("POST /widgets: valid token creates a widget with an embed snippet", async () => {
  const { app } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const res = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(token) });
  assert.equal(res.status, 201);
  assert.equal(res.body.title, "Join our newsletter");
  assert.equal(res.body.version, 1);
  assert.match(res.body.embedSnippet, /widget\.v1\.js\?id=\d+/);
});

test("GET /widgets: rejects an invalid field type with 400", async () => {
  const { app } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const res = await request(app, "POST", "/widgets", {
    body: { ...SAMPLE_WIDGET, fields: [{ name: "x", label: "X", type: "not-a-real-type" }] },
    headers: authHeader(token),
  });
  assert.equal(res.status, 400);
});

test("TENANT ISOLATION: tenant B cannot see tenant A's widget via GET /widgets/:id (404, not 403)", async () => {
  const { app } = freshApp();
  const a = await registerTenant(app, "a@example.com");
  const b = await registerTenant(app, "b@example.com");

  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(a.token) });
  const widgetId = created.body.id;

  const bAttempt = await request(app, "GET", `/widgets/${widgetId}`, { headers: authHeader(b.token) });
  assert.equal(bAttempt.status, 404, "cross-tenant access must look identical to a nonexistent widget");

  const aAttempt = await request(app, "GET", `/widgets/${widgetId}`, { headers: authHeader(a.token) });
  assert.equal(aAttempt.status, 200, "the owning tenant must still be able to read it");
});

test("TENANT ISOLATION: GET /widgets only lists the caller's own widgets, never another tenant's", async () => {
  const { app } = freshApp();
  const a = await registerTenant(app, "a@example.com");
  const b = await registerTenant(app, "b@example.com");

  await request(app, "POST", "/widgets", { body: { ...SAMPLE_WIDGET, title: "A's widget" }, headers: authHeader(a.token) });
  await request(app, "POST", "/widgets", { body: { ...SAMPLE_WIDGET, title: "B's widget" }, headers: authHeader(b.token) });

  const aList = await request(app, "GET", "/widgets", { headers: authHeader(a.token) });
  assert.equal(aList.body.length, 1);
  assert.equal(aList.body[0].title, "A's widget");
});

test("TENANT ISOLATION: tenant B cannot PATCH tenant A's widget", async () => {
  const { app } = freshApp();
  const a = await registerTenant(app, "a@example.com");
  const b = await registerTenant(app, "b@example.com");
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(a.token) });

  const attempt = await request(app, "PATCH", `/widgets/${created.body.id}`, {
    body: { title: "hijacked" },
    headers: authHeader(b.token),
  });
  assert.equal(attempt.status, 404);
});

test("TENANT ISOLATION: tenant B cannot DELETE tenant A's widget", async () => {
  const { app, db } = freshApp();
  const a = await registerTenant(app, "a@example.com");
  const b = await registerTenant(app, "b@example.com");
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(a.token) });

  const attempt = await request(app, "DELETE", `/widgets/${created.body.id}`, { headers: authHeader(b.token) });
  assert.equal(attempt.status, 404);

  const stillThere = db.prepare("SELECT id FROM widgets WHERE id = ?").get(created.body.id);
  assert.ok(stillThere, "the widget must still exist — B's delete attempt must not have succeeded");
});

test("PATCH /widgets/:id: bumps the version number", async () => {
  const { app } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(token) });
  assert.equal(created.body.version, 1);

  const updated = await request(app, "PATCH", `/widgets/${created.body.id}`, {
    body: { title: "New title" },
    headers: authHeader(token),
  });
  assert.equal(updated.body.version, 2);
  assert.equal(updated.body.title, "New title");
});

test("DELETE /widgets/:id: the owner can delete their own widget", async () => {
  const { app, db } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(token) });

  const res = await request(app, "DELETE", `/widgets/${created.body.id}`, { headers: authHeader(token) });
  assert.equal(res.status, 204);
  assert.equal(db.prepare("SELECT id FROM widgets WHERE id = ?").get(created.body.id), undefined);
});

test("POST /widgets: the embed snippet is absolute, so it works pasted on another site", async () => {
  const { app } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const res = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(token) });
  // A root-relative "/widget.v1.js?id=1" resolves against the CUSTOMER's
  // domain once pasted there, and 404s — the one line this product hands
  // out would never work off-origin.
  assert.match(res.body.embedSnippet, /^<script src="http:\/\/localhost:\d+\/widget\.v1\.js\?id=\d+"><\/script>$/);
});

test("REGRESSION: DELETE a widget that has leads deletes its leads instead of 500ing on the foreign key", async () => {
  const { app, db } = freshApp();
  const { token } = await registerTenant(app, "owner@example.com");
  const created = await request(app, "POST", "/widgets", { body: SAMPLE_WIDGET, headers: authHeader(token) });

  const lead = await request(app, "POST", "/submissions", { body: { widgetId: created.body.id, data: { email: "lead@example.com" }, _hp: "" } });
  assert.equal(lead.status, 201);

  const res = await request(app, "DELETE", `/widgets/${created.body.id}`, { headers: authHeader(token) });
  assert.equal(res.status, 204);
  assert.equal(db.prepare("SELECT id FROM widgets WHERE id = ?").get(created.body.id), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE widget_id = ?").get(created.body.id).n, 0);
});
