/**
 * Real IP -> country/city lookups against two free, no-key providers,
 * tried in order. Both real implementations are exported so this file
 * is genuinely wired to the internet in production — but every
 * function here also accepts an injected provider, which is how
 * test/geo.test.js proves the fallback chain deterministically without
 * depending on those two specific services being up (or reachable —
 * see README: this sandbox's own network can't reach either one).
 *
 * `GEO_PROVIDER_A_DOWN` / `GEO_PROVIDER_B_DOWN` env vars let a human
 * force a provider to fail for a live manual demo of the fallback,
 * without needing to actually take a real service offline.
 */

const FETCH_TIMEOUT_MS = 4000;

async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** ip-api.com: http://ip-api.com/json/{ip} -> { status: "success"|"fail", country, city } */
export async function callProviderA(ip, { baseUrl = process.env.GEO_PROVIDER_A_URL ?? "http://ip-api.com/json/" } = {}) {
  if (process.env.GEO_PROVIDER_A_DOWN === "true") {
    throw new Error("Provider A forced down via GEO_PROVIDER_A_DOWN");
  }
  const res = await fetchWithTimeout(`${baseUrl}${ip}`);
  if (!res.ok) throw new Error(`Provider A returned HTTP ${res.status}`);
  const body = await res.json();
  if (body.status !== "success") throw new Error(`Provider A: ${body.message ?? "lookup failed"}`);
  return { country: body.country, city: body.city };
}

/** ipapi.co: https://ipapi.co/{ip}/json/ -> { error?: true, country_name, city } */
export async function callProviderB(ip, { baseUrl = process.env.GEO_PROVIDER_B_URL ?? "https://ipapi.co" } = {}) {
  if (process.env.GEO_PROVIDER_B_DOWN === "true") {
    throw new Error("Provider B forced down via GEO_PROVIDER_B_DOWN");
  }
  const res = await fetchWithTimeout(`${baseUrl}/${ip}/json/`);
  if (!res.ok) throw new Error(`Provider B returned HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`Provider B: ${body.reason ?? "lookup failed"}`);
  return { country: body.country_name, city: body.city };
}

/**
 * The fallback chain itself: A, then B, then give up cleanly. Never
 * throws — a submission with no geo data is a successful, degraded
 * result, not a failure.
 */
export async function enrichIp(ip, { providerA = callProviderA, providerB = callProviderB } = {}) {
  if (!ip) return { country: null, city: null, provider: null };

  try {
    const result = await providerA(ip);
    return { ...result, provider: "A" };
  } catch {
    try {
      const result = await providerB(ip);
      return { ...result, provider: "B" };
    } catch {
      return { country: null, city: null, provider: null };
    }
  }
}
