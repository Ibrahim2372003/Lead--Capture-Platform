import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb } from "./db.js";
import { createAuthRouter } from "./routes/auth.js";
import { createWidgetsRouter } from "./routes/widgets.js";
import { createDeliveryRouter } from "./routes/delivery.js";
import { createSubmissionsRouter } from "./routes/submissions.js";
import { createDashboardRouter } from "./routes/dashboard.js";
import { createIpRateLimiter, createWidgetRateLimiter } from "./lib/rateLimiter.js";
import { registerHandler, startWorker } from "./lib/jobs.js";
import { OG_CARD_PNG } from "./og-card.js";

// Fully public, any origin — this is the entire point of an embeddable
// widget. `origin: true` reflects the caller's Origin header back
// rather than a literal "*", which is what correctly answers a
// preflight for a request from an arbitrary customer site.
const PUBLIC_CORS = cors({ origin: true, methods: ["GET", "POST", "OPTIONS"] });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

/**
 * `db` and `geoProviders` are both injected — a test builds its own
 * in-memory db and can swap in mock geo providers, exactly the
 * dependency-injection shape used for every other untestable-for-real
 * external dependency in this program (an LLM call, a PDF renderer,
 * now an IP geolocation API).
 */
export function createApp({ db, jwtSecret = process.env.JWT_SECRET ?? "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiYWRtaW4iOnRydWUsImlhdCI6MTUxNjIzOTAyMn0.KMUFsIDTnFmyG3nMiGM6H9FNFUROf3wh7SmqJp-QV30"
, geoProviders = {} }) {
  const app = express();

  // Exactly one proxy (Vercel, Render, Fly, any load balancer) sits in
  // front of this app in a real deployment, so `req.ip` should come from
  // the X-Forwarded-For entry that proxy appended, not from the socket.
  // Without this, express-rate-limit keys every visitor to the proxy's
  // own address — one shared 5-per-10s bucket for the whole site — and
  // logs an ERR_ERL_UNEXPECTED_X_FORWARDED_FOR validation error on every
  // request. `1` (not `true`) trusts only the first hop, so a client
  // cannot spoof its own IP by sending X-Forwarded-For itself.
  app.set("trust proxy", 1);

  app.use(express.json({ limit: "100kb" }));

  // Body-parser errors (malformed JSON, or a payload over the 100kb
  // limit) are thrown BEFORE any route handler runs, and Express's own
  // default error handler responds with an HTML error page — a real
  // bug found by actually sending a 200KB payload and reading the raw
  // response body, not by reading the code (the status code, 413, was
  // already correct; only the body wasn't JSON). Every error response
  // in this API is JSON; this makes body-parser failures no exception.
  app.use((err, _req, res, next) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "payload_too_large", message: "Request body exceeds the 100kb limit." });
    }
    if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
      return res.status(400).json({ error: "invalid_json", message: "Request body is not valid JSON." });
    }
    next(err);
  });

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  // The 1200x630 link-preview card (LinkedIn, WhatsApp, Slack, X). It lives in
  // memory as base64 in src/og-card.js, so it needs no file on disk and no
  // entry in the static directory. Registered before express.static below.
  app.get("/og.png", (_req, res) => {
    res
      .set("Cache-Control", "public, max-age=31536000, immutable")
      .type("png")
      .send(OG_CARD_PNG);
  });

  app.use("/auth", createAuthRouter({ db, jwtSecret }));

  // Mounted BEFORE the authenticated /widgets router on purpose: both
  // routers define paths under /widgets/*, and Express tries `.use()`
  // mounts in registration order. This exact ordering is the fix for a
  // real bug found by actually curling the running server — with the
  // authenticated router mounted first, its blanket
  // `router.use(requireAuth(...))` intercepted every /widgets/* request
  // (including the public .../:id/config one) before Express ever got
  // to try matching it against the delivery router's own route,
  // returning 401 for a route that's supposed to need no auth at all.
  app.use(PUBLIC_CORS, createDeliveryRouter({ db }));

  // The demo pages: a landing page that explains the product and embeds a
  // real widget, and a dashboard that signs in with the seeded demo account.
  // Plain HTML/CSS/JS, no build step, served from the same app so the API
  // and the pages can never be on different origins. Mounted after the
  // delivery router so /widget.v1.js keeps its own immutable cache header,
  // and before the API routers so `/` is the landing page.
  app.use(express.static(PUBLIC_DIR));

  app.use("/widgets", createWidgetsRouter({ db, jwtSecret }));
  app.use("/dashboard", createDashboardRouter({ db, jwtSecret }));

  // Public, cross-origin surface: the submission endpoint. Rate
  // limiting sits in front of the submission pipeline specifically —
  // the config/bundle endpoints above are cheap, cacheable GETs, not
  // worth guarding the same way.
  app.use(
    "/submissions",
    PUBLIC_CORS,
    createIpRateLimiter(),
    createWidgetRateLimiter(),
    createSubmissionsRouter({ db, geoProviders })
  );

  // Unknown routes get the same JSON shape as every other API response —
  // Express's built-in 404 is an HTML page, which contradicts the "every
  // response from this API is JSON" rule the rest of this file enforces
  // (and looks broken to anyone poking at the deployment).
  app.use((req, res) =>
    res.status(404).json({ error: "not_found", message: `No route for ${req.method} ${req.path}.` })
  );

  // Final catch-all: any error that reaches this point is genuinely
  // unexpected (every route above handles its own known failure
  // modes with a specific status code). Still answered as JSON, on
  // the same "every response from this API is JSON, no exceptions"
  // principle as the body-parser error handler above — an uncaught
  // bug should be a clean 500, not an HTML stack trace leaking to
  // a public-facing endpoint.
  app.use((err, _req, res, _next) => {
    console.error("Unhandled error:", err);
    res.status(500).json({ error: "internal_error", message: "Something went wrong." });
  });

  return app;
}

/** What "send a confirmation email" actually does in this $0 build — see README's "Realistic scope" note. */
function registerNotificationHandler(db) {
  registerHandler("send_notification", async (payload) => {
    const submission = db.prepare("SELECT * FROM submissions WHERE id = ?").get(payload.submissionId);
    if (!submission) throw new Error(`Submission #${payload.submissionId} not found — cannot notify.`);
    console.log(
      `[notification] New lead on widget #${payload.widgetId}: ${submission.data_json} (from ${submission.country ?? "unknown location"})`
    );
  });
}

// Cross-platform "is this file being run directly, not imported by a
// test" check. The naive version of this (`import.meta.url ===
// \`file://${process.argv[1]}\``) is a real bug on Windows: argv[1]
// there is a backslash-separated path with a drive letter
// (D:\...\server.js), but import.meta.url is always a proper file URL
// (file:///D:/.../server.js) — forward slashes, three slashes after
// the scheme for an absolute path. Those two strings can never be
// equal on Windows, so this whole block silently never ran: no
// "listening" log, no error, the process just started and exited
// clean. pathToFileURL() does the same OS-aware conversion Node uses
// internally for import.meta.url, so the comparison is correct on
// every platform, not just the one this was tested on.
// `process.argv[1]` is undefined whenever this module is imported rather
// than run as the process entrypoint (`node -e "import(...)"`, a test
// runner, a serverless platform's own loader). pathToFileURL(undefined)
// then THROWS at module load — the whole module fails to import, which
// on a platform that loads this file as its function entrypoint is an
// immediate 500 on every request, not a quiet no-op. Guarding argv[1]
// keeps "imported" meaning "just the factory", as intended.
const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const db = openDb();
  registerNotificationHandler(db);
  const app = createApp({ db });

  const stopWorker = startWorker(db, {
    intervalMs: Number(process.env.JOB_POLL_INTERVAL_MS ?? 1000),
    maxAttempts: Number(process.env.JOB_MAX_ATTEMPTS ?? 3),
  });

  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => {
    console.log(`lead-capture-platform listening on :${port}`);
    console.log( `http://localhost:${port}`)
  });

  process.on("SIGTERM", () => {
    stopWorker();
    server.close();
  });
}
