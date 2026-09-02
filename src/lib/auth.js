import bcryptjs from "bcryptjs";
import pkg from "jsonwebtoken";

const { sign, verify } = pkg;
const JWT_EXPIRES_IN = "24h";

export async function hashPassword(password) {
  return bcryptjs.hash(password, 10);
}

export async function verifyPassword(password, hash) {
  return bcryptjs.compare(password, hash);
}

export function signToken(tenantId, secret) {
  return sign({ tenantId }, secret, { expiresIn: JWT_EXPIRES_IN });
}

/** Returns the decoded payload, or null on any invalid/expired/malformed token — never throws. */
export function verifyToken(token, secret) {
  try {
    return verify(token, secret);
  } catch {
    return null;
  }
}

/**
 * Express middleware: rejects a request with no valid `Authorization:
 * Bearer <token>` before it ever reaches route logic — "requests
 * without valid auth are rejected" is enforced in exactly one place,
 * not re-implemented per route.
 */
export function requireAuth(secret) {
  return (req, res, next) => {
    const header = req.headers.authorization ?? "";
    const [scheme, token] = header.split(" ");

    if (scheme !== "Bearer" || !token) {
      return res.status(401).json({ error: "unauthorized", message: "Missing or malformed Authorization header." });
    }

    const payload = verifyToken(token, secret);
    if (!payload) {
      return res.status(401).json({ error: "unauthorized", message: "Invalid or expired token." });
    }

    req.tenantId = payload.tenantId;
    next();
  };
}
