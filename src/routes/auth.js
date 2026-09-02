import { Router } from "express";
import crypto from "node:crypto";
import { RegisterSchema, LoginSchema, formatZodError } from "../lib/validation.js";
import { hashPassword, verifyPassword, signToken } from "../lib/auth.js";

export function createAuthRouter({ db, jwtSecret }) {
  const router = Router();

  router.post("/register", async (req, res) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", message: formatZodError(parsed.error) });
    }

    const { email, password } = parsed.data;
    const existing = db.prepare("SELECT id FROM tenants WHERE email = ?").get(email);
    if (existing) {
      return res.status(409).json({ error: "email_taken", message: "An account with this email already exists." });
    }

    const passwordHash = await hashPassword(password);
    const apiKey = crypto.randomBytes(24).toString("hex");

    const { lastInsertRowid: tenantId } = db
      .prepare("INSERT INTO tenants (email, password_hash, api_key) VALUES (?, ?, ?)")
      .run(email, passwordHash, apiKey);

    const token = signToken(tenantId, jwtSecret);
    return res.status(201).json({ tenantId, apiKey, token });
  });

  router.post("/login", async (req, res) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", message: formatZodError(parsed.error) });
    }

    const { email, password } = parsed.data;
    const tenant = db.prepare("SELECT id, password_hash FROM tenants WHERE email = ?").get(email);

    // Same 401 whether the email doesn't exist or the password is
    // wrong — a different message for "no such account" is exactly
    // the kind of detail that turns a login form into a way to
    // enumerate every registered email address.
    if (!tenant) {
      return res.status(401).json({ error: "invalid_credentials", message: "Incorrect email or password." });
    }
    const validPassword = await verifyPassword(password, tenant.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: "invalid_credentials", message: "Incorrect email or password." });
    }

    const token = signToken(tenant.id, jwtSecret);
    return res.status(200).json({ tenantId: tenant.id, token });
  });

  return router;
}
