import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { request } from "./helpers.js";
import { escapeHtml, formatDate, describeData, scalePercent, formatDayLabel } from "../public/app.js";

function freshApp() {
  const db = openDb(":memory:");
  return { db, app: createApp({ db, jwtSecret: "test-secret" }) };
}

test("GET / serves the landing page, with the real embed tag on it", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(res.body, /Capture leads on any website/);
  // The demo widget on the landing page is the real bundle, pinned to the
  // id the seed writes — not a screenshot or a mock form.
  assert.match(res.body, /<script src="\/widget\.v1\.js\?id=1"><\/script>/);
});

test("GET /dashboard.html serves the demo dashboard", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/dashboard.html");
  assert.equal(res.status, 200);
  assert.match(res.body, /demo@example\.com/);
});

test("the demo pages' CSS and JS are served as static assets", async () => {
  const { app } = freshApp();
  for (const [path, type] of [["/styles.css", /text\/css/], ["/app.js", /javascript/]]) {
    const res = await request(app, "GET", path);
    assert.equal(res.status, 200, `${path} should be served`);
    assert.match(res.headers.get("content-type"), type, `${path} content type`);
  }
});

test("REGRESSION: express.static does not shadow the versioned bundle's cache header", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/widget.v1.js");
  assert.equal(res.status, 200);
  // The delivery router sets this; public/widget.v1.js is also on disk, so a
  // static mount placed before the delivery router would silently serve the
  // same bytes with max-age=0 and undo the whole versioned-URL cache design.
  assert.match(res.headers.get("cache-control"), /immutable/);
});

test("an unknown path still gets a JSON 404, not the landing page", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/definitely-not-a-page");
  assert.equal(res.status, 404);
  assert.equal(res.body.error, "not_found");
});

test("escapeHtml neutralises anything a lead could put in the dashboard", () => {
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  assert.equal(escapeHtml("O'Brien & co"), "O&#39;Brien &amp; co");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
});

test("formatDate reads SQLite's zone-less UTC timestamp as UTC, not Invalid Date", () => {
  const formatted = formatDate("2026-12-08 00:51:00");
  assert.doesNotMatch(formatted, /Invalid/);
  assert.match(formatted, /Dec/);
  assert.equal(formatDate(""), "");
});

test("describeData renders a lead's field values, and survives junk", () => {
  assert.equal(describeData({ name: "Omar Hafez", email: "omar@example.com" }), "Omar Hafez · omar@example.com");
  assert.equal(describeData(null), "");
  assert.equal(describeData("not-an-object"), "");
});

test("scalePercent keeps a non-zero day visible and an empty day at zero", () => {
  assert.equal(scalePercent(5, 5), 100);
  assert.equal(scalePercent(1, 100), 4);
  assert.equal(scalePercent(0, 5), 0);
  assert.equal(scalePercent(3, 0), 0);
});

test("formatDayLabel turns SQLite's day key into a readable axis label", () => {
  const label = formatDayLabel("2026-12-07");
  // Locale decides the order ("Mon 7" or "7 Mon"), so assert the shape, not one spelling.
  assert.match(label, /^(\d{1,2}\s[A-Za-z]{3,4}|[A-Za-z]{3,4}\s\d{1,2})$/);
  assert.equal(formatDayLabel(""), "");
});
