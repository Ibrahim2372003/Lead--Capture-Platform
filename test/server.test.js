import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { createApp } from "../src/server.js";
import { request } from "./helpers.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function freshApp() {
  const db = openDb(":memory:");
  return { db, app: createApp({ db, jwtSecret: "test-secret" }) };
}

test("REGRESSION: importing src/server.js with no process.argv[1] must not throw", () => {
  // Any host that loads this file as its own entrypoint (a serverless
  // platform's loader, a wrapper script, `node -e "import(...)"`) can
  // have no argv[1]. The old guard called pathToFileURL(undefined)
  // eagerly at module load, which threw ERR_INVALID_ARG_TYPE and took
  // the whole module down before a single route was registered.
  const out = execFileSync(process.execPath, ["-e", "import('./src/server.js').then((m) => console.log(Object.keys(m).join(',')))"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.match(out, /createApp/);
});

test("GET /no-such-route -> JSON 404, same shape as every other error", async () => {
  const { app } = freshApp();
  const res = await request(app, "GET", "/no-such-route");
  assert.equal(res.status, 404);
  assert.equal(res.body.error, "not_found");
});
