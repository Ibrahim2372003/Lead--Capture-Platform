import { Router } from "express";
import { SubmissionSchema, formatZodError } from "../lib/validation.js";
import { enrichIp } from "../lib/geo.js";
import { enqueueJob } from "../lib/jobs.js";

function getClientIp(req) {
  // `req.ip` already honours the `trust proxy` setting (see
  // src/server.js): behind one proxy it is the address that proxy saw,
  // so a client cannot spoof it by sending its own X-Forwarded-For.
  // Reading the raw header and taking its FIRST entry (the old code)
  // did exactly that — the first entry is whatever the caller typed.
  if (req.ip) return req.ip.replace(/^::ffff:/, "");

  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress;
}

export function createSubmissionsRouter({ db, geoProviders = {} }) {
  const router = Router();

  router.post("/", async (req, res) => {
    const parsed = SubmissionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", message: formatZodError(parsed.error) });
    }
    const { widgetId, data, _hp } = parsed.data;

    const widget = db.prepare("SELECT id, tenant_id FROM widgets WHERE id = ?").get(widgetId);
    if (!widget) {
      return res.status(404).json({ error: "not_found", message: "No widget with that id." });
    }

    // Honeypot: a filled hidden field means a bot, not a person — see
    // public/widget.v1.js for why a real (visually hidden) field
    // catches more bots than type="hidden" does. Stored as spam and
    // excluded from dashboard stats, but the response looks identical
    // to a real success — "without telling the bot why" (glossary).
    const isSpam = _hp.trim().length > 0;

    const ip = getClientIp(req);
    // A spam submission skips the geo lookup entirely — no reason to
    // spend two HTTP calls enriching a row nobody will ever look at.
    const geo = isSpam ? { country: null, city: null, provider: null } : await enrichIp(ip, geoProviders);

    const { lastInsertRowid: submissionId } = db
      .prepare(
        `INSERT INTO submissions (widget_id, tenant_id, data_json, ip, country, city, geo_provider, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(widget.id, widget.tenant_id, JSON.stringify(data), ip, geo.country, geo.city, geo.provider, isSpam ? "spam" : "stored");

    // The safe side effect: enqueued, not awaited. Whatever happens to
    // this job — success, retry, eventual permanent failure — cannot
    // change the response already being sent below. This is also this
    // capstone's background job: the enqueue is an instant INSERT: the
    // actual send happens on the worker's own schedule (src/lib/jobs.js).
    if (!isSpam) {
      enqueueJob(db, "send_notification", { submissionId, widgetId: widget.id, tenantId: widget.tenant_id });
    }

    return res.status(201).json({ id: submissionId, status: isSpam ? "spam" : "stored" });
  });

  return router;
}
