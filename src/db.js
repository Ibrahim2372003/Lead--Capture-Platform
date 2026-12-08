import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Where the SQLite file lives. A host with an ephemeral disk (Render's free
// tier, a container, a CI runner) can point DB_PATH at whatever path it does
// let the process write to; the default keeps it beside the source.
const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(__dirname, "..", "lead_capture.db");
const MIGRATION_PATH = path.join(__dirname, "migrations", "001_init.sql");

/**
 * Opens (creating if needed) the database and applies the migration.
 * `dbPath` is overridable — tests pass ":memory:" so every test file
 * gets its own isolated database instead of fighting over one file.
 */
export function openDb(dbPath = DEFAULT_DB_PATH) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  const migrationSql = readFileSync(MIGRATION_PATH, "utf-8");
  db.exec(migrationSql);
  return db;
}
