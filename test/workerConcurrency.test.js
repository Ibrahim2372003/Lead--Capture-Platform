import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { registerHandler, enqueueJob, startWorker } from "../src/lib/jobs.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("REGRESSION: startWorker never lets two ticks overlap, even with a slow handler processing a multi-job batch", async () => {
  // This is the exact scenario the old `setInterval`-based startWorker
  // got wrong: tick 1's SELECT grabs a whole batch of queued jobs as
  // one in-memory snapshot, then works through them one by one. If the
  // handler is slow enough that intervalMs elapses before tick 1
  // finishes the batch, `setInterval` fires tick 2 anyway — tick 2's
  // own SELECT finds the jobs tick 1 hasn't reached yet still
  // 'queued' (tick 1 only flips a job to 'running' right before it
  // processes that specific one), and BOTH ticks end up processing the
  // same later jobs in the batch. A job whose real effect isn't
  // idempotent (unlike this test's counter) would then fire twice for
  // one event. `setTimeout`-based scheduling can't do this: tick 2
  // can't even start its SELECT until tick 1's entire runJobsOnce call
  // — the whole batch — has resolved.
  const db = openDb(":memory:");
  const callCounts = new Map(); // jobId -> times the handler actually ran

  registerHandler("slow-job", async (payload) => {
    callCounts.set(payload.jobId, (callCounts.get(payload.jobId) ?? 0) + 1);
    await sleep(120); // slow enough that a short intervalMs would overlap under the old bug
  });

  const jobIds = [];
  for (let i = 0; i < 4; i += 1) {
    const id = enqueueJob(db, "slow-job", {});
    db.prepare("UPDATE jobs SET payload_json = ? WHERE id = ?").run(JSON.stringify({ jobId: id }), id);
    jobIds.push(id);
  }

  // Deliberately shorter than the handler's own 120ms — this is
  // exactly the condition that exposed the bug under setInterval.
  const stopWorker = startWorker(db, { intervalMs: 40, maxAttempts: 3 });

  // 4 jobs x 120ms each, worst case fully serial ~480ms — give it real
  // wall-clock room to finish the whole batch.
  await sleep(900);
  stopWorker();

  for (const id of jobIds) {
    assert.equal(callCounts.get(id), 1, `job ${id}'s handler must have run exactly once, not ${callCounts.get(id)} times`);
  }

  const rows = db.prepare("SELECT id, status, attempts FROM jobs").all();
  for (const row of rows) {
    assert.equal(row.status, "done");
    assert.equal(row.attempts, 1, `job ${row.id} must show exactly 1 attempt, not ${row.attempts}`);
  }

  db.close();
});

test("startWorker: stop() actually stops future ticks — no processing after stop", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  registerHandler("stoppable-job", async () => {
    calls += 1;
  });
  enqueueJob(db, "stoppable-job", {});

  const stopWorker = startWorker(db, { intervalMs: 30 });
  await sleep(50); // let it process the one job
  assert.equal(calls, 1);

  stopWorker();
  enqueueJob(db, "stoppable-job", {}); // a second job queued AFTER stopping
  await sleep(150); // plenty of time for a tick to have fired if it were still running

  assert.equal(calls, 1, "no new job should be processed after stop() — the worker must not still be ticking");
  db.close();
});
