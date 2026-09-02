import { rateLimit } from "express-rate-limit";

/** Per-IP limiter on the public submission endpoint. A flood from one IP gets 429s; everyone else is unaffected. */
export function createIpRateLimiter({
  windowMs = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 10000),
  max = Number(process.env.RATE_LIMIT_MAX_PER_IP ?? 5),
} = {}) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "rate_limited", message: "Too many requests from this IP. Try again shortly." });
    },
  });
}

/**
 * Per-widget limiter, hand-rolled rather than pulled from a library —
 * express-rate-limit keys by IP by design; this keys by widgetId
 * instead, since a distributed flood (many IPs, one widget) is a real,
 * different attack the per-IP limiter alone doesn't catch.
 *
 * `now` is injectable specifically so a test can simulate the window
 * elapsing without a real `sleep()` — same "make time controllable in
 * a test" shape used for the job queue's backoff.
 */
export function createWidgetRateLimiter({ windowMs = 10000, max = 20, now = () => Date.now() } = {}) {
  const hits = new Map(); // widgetId -> [timestamps]

  return (req, res, next) => {
    const widgetId = req.body?.widgetId ?? req.params?.id;
    if (!widgetId) return next();

    const currentTime = now();
    const windowStart = currentTime - windowMs;
    const recent = (hits.get(widgetId) ?? []).filter((t) => t > windowStart);

    if (recent.length >= max) {
      return res.status(429).json({ error: "rate_limited", message: "Too many submissions for this widget. Try again shortly." });
    }

    recent.push(currentTime);
    hits.set(widgetId, recent);
    next();
  };
}
