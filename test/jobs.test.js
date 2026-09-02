import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { registerHandler, enqueueJob, runJobsOnce } from "../src/lib/jobs.js";

test("enqueueJob + runJobsOnce: a successful handler marks the job done", async () => {
  const db = openDb(":memory:");
  let handlerCalledWith = null;
  registerHandler("test-success", async (payload) => {
    handlerCalledWith = payload;
  });

  const jobId = enqueueJob(db, "test-success", { hello: "world" });
  const results = await runJobsOnce(db);

  assert.equal(results.length, 1);
  assert.equal(results[0].status, "done");
  assert.deepEqual(handlerCalledWith, { hello: "world" });

  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
  assert.equal(row.status, "done");
  assert.equal(row.attempts, 1);
  db.close();
});

test("runJobsOnce: a failing handler retries (not immediately failed) before max attempts", async () => {
  const db = openDb(":memory:");
  registerHandler("test-flaky", async () => {
    throw new Error("simulated transient failure");
  });

  const jobId = enqueueJob(db, "test-flaky", {});
  const results = await runJobsOnce(db, { maxAttempts: 3 });

  assert.equal(results[0].status, "retrying");
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
  assert.equal(row.status, "queued", "should go back to queued for the next attempt, not stay running");
  assert.equal(row.attempts, 1);
  assert.match(row.last_error, /simulated transient failure/);
  // run_after should be pushed into the future, not immediately due again
  assert.ok(new Date(row.run_after + "Z").getTime() > Date.now(), "run_after should be in the future (backoff)");
  db.close();
});

test("runJobsOnce: a job that's not yet due (still in backoff) is not picked up", async () => {
  const db = openDb(":memory:");
  registerHandler("test-not-due", async () => {});
  enqueueJob(db, "test-not-due", {});
  // Manually push run_after into the future, simulating a job mid-backoff.
  db.exec("UPDATE jobs SET run_after = datetime('now', '+1 hour')");

  const results = await runJobsOnce(db);
  assert.equal(results.length, 0, "a job not yet due should not be processed");
  db.close();
});

test("runJobsOnce: after maxAttempts, the job is marked failed AND the failure alert fires exactly once", async () => {
  const db = openDb(":memory:");
  registerHandler("test-always-fails", async () => {
    throw new Error("permanent failure");
  });

  let alerts = [];
  const onFailureAlert = (info) => alerts.push(info);

  const jobId = enqueueJob(db, "test-always-fails", {});

  // Attempt 1 -> retrying
  await runJobsOnce(db, { maxAttempts: 2, onFailureAlert });
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId).status, "queued");
  assert.equal(alerts.length, 0, "no alert yet — retries remain");

  // Force it due again immediately (bypassing real backoff wait, for the test)
  db.prepare("UPDATE jobs SET run_after = datetime('now') WHERE id = ?").run(jobId);

  // Attempt 2 -> exhausted, should fail + alert
  await runJobsOnce(db, { maxAttempts: 2, onFailureAlert });

  const finalRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
  assert.equal(finalRow.status, "failed");
  assert.equal(finalRow.attempts, 2);
  assert.equal(alerts.length, 1, "the failure alert must fire exactly once, at final failure");
  assert.equal(alerts[0].id, jobId);
  assert.match(alerts[0].error, /permanent failure/);
  db.close();
});

test("runJobsOnce: an unregistered job type fails cleanly instead of crashing the worker", async () => {
  const db = openDb(":memory:");
  enqueueJob(db, "no-such-handler-registered", {});
  const results = await runJobsOnce(db, { maxAttempts: 1 });
  assert.equal(results[0].status, "failed");
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(results[0].id);
  assert.match(row.last_error, /No handler registered/);
  db.close();
});

test("runJobsOnce: multiple queued jobs are all processed in one tick, in order", async () => {
  const db = openDb(":memory:");
  const order = [];
  registerHandler("test-order", async (payload) => {
    order.push(payload.n);
  });
  enqueueJob(db, "test-order", { n: 1 });
  enqueueJob(db, "test-order", { n: 2 });
  enqueueJob(db, "test-order", { n: 3 });

  const results = await runJobsOnce(db);
  assert.equal(results.length, 3);
  assert.deepEqual(order, [1, 2, 3]);
  db.close();
});
