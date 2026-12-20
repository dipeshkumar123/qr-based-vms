import pg from 'pg';
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, '../db/schema.sql');

const MIGRATION_STATEMENTS = [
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

async function migrate() {
  const client = await pool.connect();
  try {
    console.log('Running database migration...');

    const schema = await fs.readFile(schemaPath, 'utf8');
    await client.query(schema);
    console.log('✓ base schema ensured');

    for (const sql of MIGRATION_STATEMENTS) {
      await client.query(sql);
    }
    console.log('✓ columns and indexes ensured');
    console.log('Migration completed successfully!');
  } catch (error) {
    console.error('Migration failed:', error);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate();
