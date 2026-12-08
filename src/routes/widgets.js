import { Router } from "express";
import { requireAuth } from "../lib/auth.js";
import { WidgetCreateSchema, WidgetUpdateSchema, formatZodError } from "../lib/validation.js";

// The snippet is what a customer pastes into their OWN site, so it has to
// be absolute. A root-relative `/widget.v1.js?id=1` resolves against
// whatever domain the snippet was pasted into and 404s there — the one
// line the whole product exists to hand out would never work.
function serializeWidget(row, baseUrl = "") {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    description: row.description,
    fields: JSON.parse(row.fields_json),
    buttonText: row.button_text,
    displayOptions: JSON.parse(row.display_options_json),
    version: row.version,
    embedSnippet: `<script src="${baseUrl}/widget.v1.js?id=${row.id}"></script>`,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function baseUrlOf(req) {
  return `${req.protocol}://${req.get("host")}`;
}

export function createWidgetsRouter({ db, jwtSecret }) {
  const router = Router();
  router.use(requireAuth(jwtSecret));

  router.post("/", (req, res) => {
    const parsed = WidgetCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", message: formatZodError(parsed.error) });
    }
    const { type, title, description, fields, buttonText, displayOptions } = parsed.data;

    const { lastInsertRowid: id } = db
      .prepare(
        `INSERT INTO widgets (tenant_id, type, title, description, fields_json, button_text, display_options_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(req.tenantId, type, title, description, JSON.stringify(fields), buttonText, JSON.stringify(displayOptions));

    const row = db.prepare("SELECT * FROM widgets WHERE id = ?").get(id);
    return res.status(201).json(serializeWidget(row, baseUrlOf(req)));
  });

  router.get("/", (req, res) => {
    // Tenant isolation, enforced in the query itself, not filtered
    // after the fact — "tenant A cannot read tenant B's widgets" has
    // to be true even if a later route handler forgets to check it.
    const rows = db.prepare("SELECT * FROM widgets WHERE tenant_id = ? ORDER BY id DESC").all(req.tenantId);
    return res.json(rows.map((row) => serializeWidget(row, baseUrlOf(req))));
  });

  router.get("/:id", (req, res) => {
    const row = db.prepare("SELECT * FROM widgets WHERE id = ? AND tenant_id = ?").get(req.params.id, req.tenantId);
    // A cross-tenant id and a nonexistent id get the identical 404 —
    // on purpose. Distinguishing "not yours" from "doesn't exist"
    // would let a tenant probe for which widget ids exist at all.
    if (!row) return res.status(404).json({ error: "not_found", message: "No widget with that id." });
    return res.json(serializeWidget(row, baseUrlOf(req)));
  });

  router.patch("/:id", (req, res) => {
    const existing = db.prepare("SELECT * FROM widgets WHERE id = ? AND tenant_id = ?").get(req.params.id, req.tenantId);
    if (!existing) return res.status(404).json({ error: "not_found", message: "No widget with that id." });

    const parsed = WidgetUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", message: formatZodError(parsed.error) });
    }

    const merged = {
      type: parsed.data.type ?? existing.type,
      title: parsed.data.title ?? existing.title,
      description: parsed.data.description ?? existing.description,
      fields: parsed.data.fields ?? JSON.parse(existing.fields_json),
      buttonText: parsed.data.buttonText ?? existing.button_text,
      displayOptions: parsed.data.displayOptions ?? JSON.parse(existing.display_options_json),
    };

    // Bumping `version` here is what lets the delivery layer cache the
    // versioned bundle/config aggressively while still reflecting an
    // edit immediately — see src/routes/delivery.js.
    db.prepare(
      `UPDATE widgets SET type = ?, title = ?, description = ?, fields_json = ?, button_text = ?, display_options_json = ?,
       version = version + 1, updated_at = datetime('now') WHERE id = ?`
    ).run(merged.type, merged.title, merged.description, JSON.stringify(merged.fields), merged.buttonText, JSON.stringify(merged.displayOptions), req.params.id);

    const row = db.prepare("SELECT * FROM widgets WHERE id = ?").get(req.params.id);
    return res.json(serializeWidget(row, baseUrlOf(req)));
  });

  router.delete("/:id", (req, res) => {
    const existing = db.prepare("SELECT id FROM widgets WHERE id = ? AND tenant_id = ?").get(req.params.id, req.tenantId);
    if (!existing) return res.status(404).json({ error: "not_found", message: "No widget with that id." });

    // submissions.widget_id is a foreign key with `PRAGMA foreign_keys =
    // ON`, so deleting a widget that has ever received a lead used to
    // throw SQLITE_CONSTRAINT_FOREIGNKEY and answer 500 — a widget with
    // leads could never be deleted at all. Deleting the widget's leads
    // with it, in one transaction, is what "delete this widget" means.
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM submissions WHERE widget_id = ?").run(req.params.id);
      db.prepare("DELETE FROM widgets WHERE id = ?").run(req.params.id);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return res.status(204).send();
  });

  return router;
}
