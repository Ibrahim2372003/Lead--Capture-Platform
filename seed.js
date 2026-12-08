import { pathToFileURL } from "node:url";
import crypto from "node:crypto";
import { openDb } from "./src/db.js";
import { hashPassword } from "./src/lib/auth.js";

export const DEMO_EMAIL = "demo@example.com";
export const DEMO_PASSWORD = "password123";

/**
 * Ids are written explicitly (tenant 1, widgets 1 and 2) rather than left
 * to AUTOINCREMENT: the landing page embeds widget 1 with a literal script
 * tag, and a demo whose widget id changes on every reseed would show an
 * empty form instead of a form. Delete-first keeps it idempotent — running
 * this twice leaves exactly one tenant, two widgets and twelve submissions,
 * not two of everything.
 */
export async function seed(db = openDb()) {
  db.exec("DELETE FROM submissions");
  db.exec("DELETE FROM widgets");
  db.exec("DELETE FROM jobs");
  db.exec("DELETE FROM tenants");

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const apiKey = crypto.randomBytes(24).toString("hex");
  db.prepare("INSERT INTO tenants (id, email, password_hash, api_key) VALUES (1, ?, ?, ?)").run(
    DEMO_EMAIL,
    passwordHash,
    apiKey
  );

  const insertWidget = db.prepare(
    `INSERT INTO widgets (id, tenant_id, type, title, description, fields_json, button_text)
     VALUES (?, 1, ?, ?, ?, ?, ?)`
  );

  insertWidget.run(
    1,
    "signup",
    "Join our newsletter",
    "Product updates, no spam.",
    JSON.stringify([{ name: "email", label: "Email address", type: "email", required: true }]),
    "Sign me up"
  );

  insertWidget.run(
    2,
    "popover",
    "Get the 2027 pricing sheet",
    "One page, sent once.",
    JSON.stringify([
      { name: "name", label: "Your name", type: "text", required: true },
      { name: "email", label: "Work email", type: "email", required: true },
    ]),
    "Send it to me"
  );

  const insertSubmission = db.prepare(
    `INSERT INTO submissions (widget_id, tenant_id, data_json, ip, country, city, geo_provider, status, created_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, datetime('now', ?))`
  );

  // Realistic leads across both widgets and the last week, including one
  // row where both geo providers failed (provider null, location unknown)
  // so the degraded path is visible in the dashboard rather than only in
  // a test.
  const leads = [
    { widgetId: 1, data: { email: "sara.mansour@gmail.com" }, ip: "203.0.113.24", country: "Egypt", city: "Cairo", provider: "A", when: "-2 hours" },
    { widgetId: 2, data: { name: "Omar Hafez", email: "omar.hafez@outlook.com" }, ip: "203.0.113.31", country: "Egypt", city: "Alexandria", provider: "A", when: "-9 hours" },
    { widgetId: 1, data: { email: "lina.khaled@example.com" }, ip: "198.51.100.14", country: "United Arab Emirates", city: "Dubai", provider: "B", when: "-1 days" },
    { widgetId: 2, data: { name: "Youssef Nabil", email: "youssef.nabil@gmail.com" }, ip: "203.0.113.57", country: "Egypt", city: "Giza", provider: "A", when: "-1 days" },
    { widgetId: 1, data: { email: "mona.saleh@yahoo.com" }, ip: "198.51.100.88", country: "Saudi Arabia", city: "Riyadh", provider: "A", when: "-2 days" },
    { widgetId: 1, data: { email: "karim.adel@gmail.com" }, ip: "203.0.113.102", country: null, city: null, provider: null, when: "-3 days" },
    { widgetId: 2, data: { name: "Nour Hassan", email: "nour.hassan@gmail.com" }, ip: "198.51.100.121", country: "Egypt", city: "Mansoura", provider: "B", when: "-4 days" },
    { widgetId: 1, data: { email: "ahmed.fathy@hotmail.com" }, ip: "203.0.113.140", country: "Jordan", city: "Amman", provider: "A", when: "-4 days" },
    { widgetId: 1, data: { email: "dina.samir@gmail.com" }, ip: "203.0.113.166", country: "Egypt", city: "Cairo", provider: "A", when: "-5 days" },
    { widgetId: 2, data: { name: "Tariq Aziz", email: "tariq.aziz@gmail.com" }, ip: "198.51.100.203", country: "Qatar", city: "Doha", provider: "A", when: "-6 days" },
    { widgetId: 1, data: { email: "j.smith@acme.io" }, ip: "198.51.100.240", country: "United States", city: "Austin", provider: "A", when: "-6 days" },
  ];

  for (const lead of leads) {
    insertSubmission.run(lead.widgetId, JSON.stringify(lead.data), lead.ip, lead.country, lead.city, lead.provider, "stored", lead.when);
  }

  // One spam row, so the dashboard's "excludes spam from every number"
  // behaviour has something real to exclude.
  insertSubmission.run(1, JSON.stringify({ email: "bot@spam.example" }), "203.0.113.99", null, null, null, "spam", "-1 days");

  return { tenantId: 1, widgetIds: [1, 2], leads: leads.length, spam: 1 };
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  // `--if-empty` is what the deploy start command runs. A host with an
  // ephemeral disk wipes the database on every restart, so the demo data has
  // to be written on boot — but reseeding blindly would delete the leads a
  // visitor submitted while the instance was up. Seed only a database that
  // has never been seeded.
  const ifEmpty = process.argv.includes("--if-empty");
  const db = openDb();
  const existing = db.prepare("SELECT COUNT(*) AS n FROM tenants").get().n;

  if (ifEmpty && existing > 0) {
    console.log(`Seed skipped: the database already has ${existing} tenant(s).`);
    process.exit(0);
  }

  seed(db)
    .then(() => {
      console.log("Seeded 1 demo tenant, 2 widgets, 12 submissions (11 leads + 1 spam).");
      console.log(`  Login:     ${DEMO_EMAIL} / ${DEMO_PASSWORD}`);
      console.log("  Landing:   /");
      console.log("  Dashboard: /dashboard.html");
      console.log('  Embed:     <script src="/widget.v1.js?id=1"></script>');
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    });
}
