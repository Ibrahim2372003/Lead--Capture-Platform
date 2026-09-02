import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { request } from "./helpers.js";

function freshApp() {
  const db = openDb(":memory:");
  const app = createApp({ db, jwtSecret: "test-secret" });
  return { db, app };
}

test("POST /auth/register: creates a tenant and returns a token", async () => {
  const { app } = freshApp();
  const res = await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "password123" } });
  assert.equal(res.status, 201);
  assert.ok(res.body.token);
  assert.ok(res.body.apiKey);
  assert.ok(res.body.tenantId);
});

test("POST /auth/register: rejects a short password with 400", async () => {
  const { app } = freshApp();
  const res = await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "short" } });
  assert.equal(res.status, 400);
});

test("POST /auth/register: rejects a duplicate email with 409", async () => {
  const { app } = freshApp();
  await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "password123" } });
  const second = await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "different123" } });
  assert.equal(second.status, 409);
});

test("POST /auth/login: correct credentials return a valid token", async () => {
  const { app } = freshApp();
  await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "password123" } });
  const res = await request(app, "POST", "/auth/login", { body: { email: "a@example.com", password: "password123" } });
  assert.equal(res.status, 200);
  assert.ok(res.body.token);
});

test("POST /auth/login: wrong password returns 401, not a 500 or a leak of which part was wrong", async () => {
  const { app } = freshApp();
  await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "password123" } });
  const res = await request(app, "POST", "/auth/login", { body: { email: "a@example.com", password: "wrongpassword" } });
  assert.equal(res.status, 401);
});

test("POST /auth/login: unknown email returns the SAME 401 message as a wrong password (no enumeration)", async () => {
  const { app } = freshApp();
  await request(app, "POST", "/auth/register", { body: { email: "a@example.com", password: "password123" } });
  const wrongPassword = await request(app, "POST", "/auth/login", { body: { email: "a@example.com", password: "wrongpassword" } });
  const unknownEmail = await request(app, "POST", "/auth/login", { body: { email: "nope@example.com", password: "whatever123" } });
  assert.equal(wrongPassword.status, unknownEmail.status);
  assert.equal(wrongPassword.body.message, unknownEmail.body.message);
});
