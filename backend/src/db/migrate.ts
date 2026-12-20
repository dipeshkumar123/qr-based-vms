import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { pool } from "./pool.js";

const MIGRATION_STATEMENTS = [
  // Older databases may have used UUID tokens. Store tokens as text.
  `ALTER TABLE visitors ALTER COLUMN qr_token TYPE TEXT USING qr_token::text`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS host TEXT`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS photo_url TEXT`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS checked_out_at TIMESTAMPTZ`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS biometric_verified BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS biometric_verified_at TIMESTAMPTZ`,
  `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
  `ALTER TABLE audit_ledger ADD COLUMN IF NOT EXISTS hash TEXT`,
  `ALTER TABLE audit_ledger ADD COLUMN IF NOT EXISTS prev_hash TEXT`,
  `ALTER TABLE audit_ledger ADD COLUMN IF NOT EXISTS event TEXT`,
  `ALTER TABLE audit_ledger ADD COLUMN IF NOT EXISTS payload TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_visitors_qr_token_unique ON visitors(qr_token)`,
  `CREATE INDEX IF NOT EXISTS idx_visitors_deleted_at ON visitors(deleted_at)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_ledger_visitor ON audit_ledger(visitor_id, created_at DESC)`,
];

/**
 * Create missing tables, columns, and indexes. Safe to run more than once.
 * Works on a brand-new database and on databases created by older runs.
 */
export async function runMigration(): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.resolve(here, "../../db/schema.sql");
  const schema = await fs.readFile(schemaPath, "utf8");

  // schema.sql creates tables, the update trigger, and indexes.
  await pool.query(schema);

  // Bring older tables up to the current column set.
  for (const sql of MIGRATION_STATEMENTS) {
    await pool.query(sql);
  }
}
