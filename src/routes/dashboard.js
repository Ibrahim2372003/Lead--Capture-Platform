import { Router } from "express";
import { requireAuth } from "../lib/auth.js";

export function createDashboardRouter({ db, jwtSecret }) {
  const router = Router();
  router.use(requireAuth(jwtSecret));

  router.get("/stats", (req, res) => {
    // Every query here is scoped to req.tenantId — the same
    // enforced-in-the-query-not-after isolation as widgets.js. Spam is
    // excluded from every number a tenant sees; it's stored for the
    // record, not shown as if it were a real lead.
    const { totalSubmissions } = db
      .prepare("SELECT COUNT(*) as totalSubmissions FROM submissions WHERE tenant_id = ? AND status = 'stored'")
      .get(req.tenantId);

    const byWidget = db
      .prepare(
        `SELECT w.id as widgetId, w.title, COUNT(s.id) as count
         FROM widgets w
         LEFT JOIN submissions s ON s.widget_id = w.id AND s.status = 'stored'
         WHERE w.tenant_id = ?
         GROUP BY w.id
         ORDER BY count DESC`
      )
      .all(req.tenantId);

    const byCountry = db
      .prepare(
        `SELECT country, COUNT(*) as count
         FROM submissions
         WHERE tenant_id = ? AND status = 'stored' AND country IS NOT NULL
         GROUP BY country
         ORDER BY count DESC`
      )
      .all(req.tenantId);

    const last7Days = db
      .prepare(
        `SELECT date(created_at) as day, COUNT(*) as count
         FROM submissions
         WHERE tenant_id = ? AND status = 'stored' AND date(created_at) >= date('now', '-7 days')
         GROUP BY day
         ORDER BY day`
      )
      .all(req.tenantId);

    return res.json({ totalSubmissions, byWidget, byCountry, last7Days });
  });

  router.get("/submissions", (req, res) => {
    const widgetIdFilter = req.query.widgetId ? Number(req.query.widgetId) : null;
    const limit = Math.min(Number(req.query.limit) || 50, 200);

    const rows = widgetIdFilter
      ? db
          .prepare(
            `SELECT id, widget_id, data_json, country, city, status, created_at FROM submissions
             WHERE tenant_id = ? AND widget_id = ? ORDER BY id DESC LIMIT ?`
          )
          .all(req.tenantId, widgetIdFilter, limit)
      : db
          .prepare(`SELECT id, widget_id, data_json, country, city, status, created_at FROM submissions WHERE tenant_id = ? ORDER BY id DESC LIMIT ?`)
          .all(req.tenantId, limit);

    return res.json(
      rows.map((r) => ({
        id: r.id,
        widgetId: r.widget_id,
        data: JSON.parse(r.data_json),
        country: r.country,
        city: r.city,
        status: r.status,
        createdAt: r.created_at,
      }))
    );
  });

  return router;
}
