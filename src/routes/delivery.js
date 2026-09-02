import { Router } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = path.join(__dirname, "..", "..", "public", "widget.v1.js");

export function createDeliveryRouter({ db }) {
  const router = Router();

  // Public, cross-origin, and deliberately short-lived — an edit to a
  // widget (see PATCH /widgets/:id bumping `version`) should reach a
  // live page within a minute, not a year.
  router.get("/widgets/:id/config", (req, res) => {
    const row = db.prepare("SELECT * FROM widgets WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "not_found", message: "No widget with that id." });

    res.set("Cache-Control", "public, max-age=60");
    return res.json({
      id: row.id,
      version: row.version,
      type: row.type,
      title: row.title,
      description: row.description,
      fields: JSON.parse(row.fields_json),
      buttonText: row.button_text,
      displayOptions: JSON.parse(row.display_options_json),
    });
  });

  // The bundle's URL itself carries the version (widget.v1.js) — the
  // actual cache-busting mechanism the brief asks for. A future
  // widget.v2.js is a new URL, so browsers holding a year-long cache of
  // v1 are never asked to notice a change; they just never fetch v2
  // until a page's <script src> is updated to point at it.
  router.get("/widget.v1.js", (_req, res) => {
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Content-Type", "application/javascript; charset=utf-8");
    return res.sendFile(BUNDLE_PATH);
  });

  return router;
}
