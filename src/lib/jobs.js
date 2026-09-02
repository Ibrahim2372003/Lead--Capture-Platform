/**
 * A real, self-contained job queue: a `jobs` table plus a worker loop
 * that ticks on its own interval, independent of any HTTP request.
 * This is the shared-requirement's "≥1 background job" and the
 * submission pipeline's "safe side effect" at once — enqueueing a job
 * returns instantly (an INSERT), and the actual work (sending the
 * notification) happens later, on the worker's own schedule, decoupled
 * from the request that queued it.
 *
 * Chosen over pulling in an external queue service on purpose: this
 * capstone's own $0 stack table lists Node/Express and SQLite/Postgres
 * — nothing else — so the job system is built from exactly those two
 * things rather than adding a dependency the brief never asked for.
 * The pattern (a status column, a poll query, attempts + backoff) is
 * the same shape as any real queue; what's hand-rolled here is the
 * storage and the poll loop, not the underlying idea.
 */

const HANDLERS = new Map();

/** Registers what a job `type` actually does. Call once per type at startup. */
export function registerHandler(type, handlerFn) {
  HANDLERS.set(type, handlerFn);
}

/** Enqueues a job — an INSERT, nothing more. The caller never waits on the handler. */
export function enqueueJob(db, type, payload) {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO jobs (type, payload_json, status, run_after) VALUES (?, ?, 'queued', datetime('now'))")
    .run(type, JSON.stringify(payload));
  return lastInsertRowid;
}

function backoffSeconds(attempts) {
  // 1st retry: 5s, 2nd: 25s, 3rd: 125s — short in dev, still a real
  // exponential curve, not a fixed delay every time.
  return 5 * 5 ** (attempts - 1);
}

/**
 * Processes every currently-due queued job once. Exported (not just
 * used inside the interval loop below) specifically so tests can call
 * it directly and assert on the result of exactly one tick, instead of
 * needing to wait on a real setInterval — same "make the async thing
 * awaitable in a test" shape as the polling logic in an earlier
 * project in this program.
 */
export async function runJobsOnce(db, { maxAttempts = 3, onFailureAlert = defaultFailureAlert } = {}) {
  const dueJobs = db
    .prepare("SELECT * FROM jobs WHERE status = 'queued' AND run_after <= datetime('now') ORDER BY id ASC")
    .all();

  const results = [];

  for (const job of dueJobs) {
    db.prepare("UPDATE jobs SET status = 'running', updated_at = datetime('now') WHERE id = ?").run(job.id);

    const handler = HANDLERS.get(job.type);
    const attempts = job.attempts + 1;

    try {
      if (!handler) throw new Error(`No handler registered for job type "${job.type}"`);
      await handler(JSON.parse(job.payload_json));
      db.prepare("UPDATE jobs SET status = 'done', attempts = ?, updated_at = datetime('now') WHERE id = ?").run(attempts, job.id);
      results.push({ id: job.id, type: job.type, status: "done" });
    } catch (err) {
      const isFinal = attempts >= maxAttempts;
      if (isFinal) {
        db.prepare("UPDATE jobs SET status = 'failed', attempts = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?").run(
          attempts,
          err.message,
          job.id
        );
        onFailureAlert({ id: job.id, type: job.type, attempts, error: err.message });
        results.push({ id: job.id, type: job.type, status: "failed" });
      } else {
        const runAfter = `datetime('now', '+${backoffSeconds(attempts)} seconds')`;
        db.prepare(`UPDATE jobs SET status = 'queued', attempts = ?, last_error = ?, run_after = ${runAfter}, updated_at = datetime('now') WHERE id = ?`).run(
          attempts,
          err.message,
          job.id
        );
        results.push({ id: job.id, type: job.type, status: "retrying", attempts });
      }
    }
  }

  return results;
}

/**
 * The failure alert: someone must find out. In this $0, no-SMTP-server
 * build that's a loud, structured console line — the same "at least
 * write it somewhere a human will see it" bar as the cost/quarantine
 * logs built in earlier assignments in this program, not a real
 * PagerDuty/Slack integration this brief never asks for.
 */
function defaultFailureAlert({ id, type, attempts, error }) {
  console.error(`[JOB FAILURE ALERT] job #${id} (${type}) failed permanently after ${attempts} attempts: ${error}`);
}

/** Starts the worker's own polling loop — decoupled from any request. Returns a stop() function. */
/**
 * Starts the worker's own polling loop — decoupled from any request.
 * A recursive setTimeout, not setInterval, and that choice is load-
 * bearing: setInterval schedules its next call on a fixed clock
 * regardless of whether the previous callback finished, so a tick that
 * runs longer than `intervalMs` (a slow handler, a burst of queued
 * jobs) would overlap with the next one — two ticks both SELECTing the
 * same 'queued' rows before either has updated them to 'running',
 * processing the same job twice. A job whose real-world effect isn't
 * idempotent (a real email API, not the console.log stand-in here)
 * would then fire twice for one event. Recursive setTimeout only
 * schedules the next tick after the current one has fully resolved, so
 * two ticks can never be in flight at once — the same one-flight-at-a-
 * time shape as the poll loops built elsewhere in this program.
 * Returns a stop() function.
 */
export function startWorker(db, { intervalMs = 1000, maxAttempts = 3 } = {}) {
  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    try {
      await runJobsOnce(db, { maxAttempts });
    } catch (err) {
      console.error("[worker] tick failed:", err.message);
    }
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
      timer.unref?.(); // never keep the process alive on its own (matters for tests)
    }
  }

  timer = setTimeout(tick, intervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
