import { openDb } from "./src/db.js";
import { hashPassword } from "./src/lib/auth.js";
import crypto from "node:crypto";

async function seed() {
  const db = openDb();

  // Delete-first: running this script twice leaves exactly one clean
  // demo tenant, not two — same idempotent-seeding lesson as every
  // other assignment in this program that ships a seed script.
  db.exec("DELETE FROM submissions");
  db.exec("DELETE FROM widgets");
  db.exec("DELETE FROM jobs");
  db.exec("DELETE FROM tenants");

  const passwordHash = await hashPassword("password123");
  const apiKey = crypto.randomBytes(24).toString("hex");
  const { lastInsertRowid: tenantId } = db
    .prepare("INSERT INTO tenants (email, password_hash, api_key) VALUES (?, ?, ?)")
    .run("demo@example.com", passwordHash, apiKey);

  const { lastInsertRowid: widgetId } = db
    .prepare(
      `INSERT INTO widgets (tenant_id, type, title, description, fields_json, button_text)
       VALUES (?, 'signup', 'Join our newsletter', 'Get product updates, no spam.', ?, 'Sign me up')`
    )
    .run(tenantId, JSON.stringify([{ name: "email", label: "Email address", type: "email", required: true }]));

  const insertSubmission = db.prepare(
    `INSERT INTO submissions (widget_id, tenant_id, data_json, ip, country, city, geo_provider, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now', ?))`
  );

  const demoLeads = [
    { email: "alice@example.com", country: "United States", city: "Springfield", daysAgo: "-1 days" },
    { email: "bob@example.com", country: "Canada", city: "Toronto", daysAgo: "-2 days" },
    { email: "carla@example.com", country: "United States", city: "Austin", daysAgo: "-3 days" },
    { email: "dev@example.com", country: "United Kingdom", city: "London", daysAgo: "-5 days" },
  ];
  for (const lead of demoLeads) {
    insertSubmission.run(widgetId, tenantId, JSON.stringify({ email: lead.email }), "203.0.113.1", lead.country, lead.city, "A", "stored", lead.daysAgo);
  }
  // One spam row, for the dashboard's "excludes spam" behavior to have something real to exclude.
  insertSubmission.run(widgetId, tenantId, JSON.stringify({ email: "bot@spam.example" }), "203.0.113.99", null, null, null, "spam", "-1 days");

  console.log("Seeded 1 demo tenant, 1 widget, 5 submissions (4 real + 1 spam).");
  console.log(`  Login:    demo@example.com / password123`);
  console.log(`  Widget id: ${widgetId}`);
  console.log(`  Embed:     <script src="http://localhost:3000/widget.v1.js?id=${widgetId}"></script>`);

  db.close();
}

seed();
