// Small, dependency-free helpers shared by the demo pages.
// Kept in one module so the logic that actually has rules (escaping,
// date formatting, bar scaling) is importable and testable in Node
// without a DOM or a build step.

/** Escape anything that came from a lead, a widget title, or the API before it goes into innerHTML. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/**
 * SQLite stores `datetime('now')` as "YYYY-MM-DD HH:MM:SS" in UTC, with no
 * zone marker. `new Date("2026-12-07 23:51:00")` is parsed as LOCAL time in
 * some browsers and Invalid Date in others, so the zone is added explicitly.
 */
export function formatDate(sqliteUtc) {
  if (!sqliteUtc) return "";
  const raw = String(sqliteUtc);
  const iso = raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** A lead's `data` is whatever fields its widget defined: render the values, not the JSON. */
export function describeData(data) {
  if (!data || typeof data !== "object") return "";
  return Object.entries(data)
    .map(([, value]) => String(value))
    .join(" · ");
}

/** Bar width for the 7-day strip: proportional, with a visible floor for a non-zero day. */
export function scalePercent(value, max) {
  const n = Number(value) || 0;
  const m = Number(max) || 0;
  if (n <= 0 || m <= 0) return 0;
  return Math.max(4, Math.round((n / m) * 100));
}

/** The 7-day strip: "2026-12-07" reads better as "Sun 7" on a chart axis. */
export function formatDayLabel(dayIso) {
  if (!dayIso) return "";
  const raw = String(dayIso);
  const date = new Date(raw.includes("T") ? raw : `${raw}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
}
