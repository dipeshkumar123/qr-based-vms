import { createHash } from "crypto";
import { pool } from "../db/pool.js";
import { CreateVisitorPayload, Visitor } from "../types/visitor.js";
import { v4 as uuidv4 } from "uuid";
import { HttpError } from "../utils/httpError.js";
import { notifyVisitorArrival } from "./notificationService.js";
import { recordEvent } from "./analyticsService.js";
import { logger } from "../utils/logger.js";

type LedgerEvent = "created" | "checked_in" | "checked_out" | "deleted" | "updated";

// Shared column list to avoid repetition
const VISITOR_COLUMNS = `id, name, email, phone, purpose, status, qr_token as "qrToken",
            checked_in_at as "checkedInAt", checked_out_at as "checkedOutAt",
            created_at as "createdAt", updated_at as "updatedAt"`;

export interface LedgerEntry {
  visitorId: number;
  event: string | null;
  hash: string;
  createdAt: string;
}

export async function createVisitor(payload: CreateVisitorPayload): Promise<Visitor> {
  const qrToken = uuidv4();
  const status: Visitor["status"] = "registered";

  // Use a transaction to ensure visitor + ledger entry are atomic
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO visitors (name, email, phone, purpose, status, qr_token)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${VISITOR_COLUMNS}`,
      [payload.name, payload.email, payload.phone, payload.purpose, status, qrToken]
    );

    const visitor = result.rows[0] as Visitor;

    // Record ledger entry within the same transaction
    await recordLedgerEntryWithClient(client, visitor, "created");

    await client.query("COMMIT");

    // Send notification about new visitor registration (fire-and-forget after commit)
    notifyVisitorArrival({
      name: visitor.name,
      email: visitor.email,
      phone: visitor.phone,
      purpose: visitor.purpose,
    }).catch((error) => {
      logger.error({ err: error }, "Failed to send arrival notification");
    });

    await recordEvent("visitor_registered", {
      visitor_id: visitor.id,
      email: visitor.email,
    });

    return visitor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findVisitorById(id: number): Promise<Visitor | null> {
  const result = await pool.query(
    `SELECT ${VISITOR_COLUMNS} FROM visitors WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  return (result.rows[0] as Visitor) ?? null;
}

export interface UpdateVisitorPayload {
  name?: string;
  email?: string;
  phone?: string;
  purpose?: string;
}

export async function updateVisitor(id: number, payload: UpdateVisitorPayload): Promise<Visitor | null> {
  const setClauses: string[] = [];
  const params: any[] = [];

  if (payload.name !== undefined) {
    params.push(payload.name);
    setClauses.push(`name = $${params.length}`);
  }
  if (payload.email !== undefined) {
    params.push(payload.email);
    setClauses.push(`email = $${params.length}`);
  }
  if (payload.phone !== undefined) {
    params.push(payload.phone);
    setClauses.push(`phone = $${params.length}`);
  }
  if (payload.purpose !== undefined) {
    params.push(payload.purpose);
    setClauses.push(`purpose = $${params.length}`);
  }

  if (setClauses.length === 0) {
    return findVisitorById(id);
  }

  setClauses.push("updated_at = NOW()");
  params.push(id);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `UPDATE visitors SET ${setClauses.join(", ")}
       WHERE id = $${params.length} AND deleted_at IS NULL
       RETURNING ${VISITOR_COLUMNS}`,
      params
    );

    const visitor = (result.rows[0] as Visitor) ?? null;
    if (visitor) {
      await recordLedgerEntryWithClient(client, visitor, "updated");
    }

    await client.query("COMMIT");
    return visitor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export interface ListVisitorsOptions {
  page?: number;
  limit?: number;
  query?: string;
  status?: Visitor["status"] | "all";
}

export async function listVisitors(options: ListVisitorsOptions = {}): Promise<{ items: Visitor[]; total: number; page: number; limit: number }> {
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const offset = (page - 1) * limit;

  const visitorColsRes = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'visitors'`
  );
  const visitorCols = new Set(visitorColsRes.rows.map((r) => r.column_name));
  const hasBiometricVerifiedCol = visitorCols.has("biometric_verified");
  const hasBiometricVerifiedAtCol = visitorCols.has("biometric_verified_at");
  const hasDeletedAtCol = visitorCols.has("deleted_at");

  // Older databases may have verification_logs with different column names.
  const verificationColsRes = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'verification_logs'`
  );
  const verificationCols = new Set(verificationColsRes.rows.map((r) => r.column_name));

  const where: string[] = [];
  const params: any[] = [];

  if (hasDeletedAtCol) {
    where.push("deleted_at IS NULL");
  }
  if (options.status && options.status !== "all") {
    params.push(options.status);
    where.push(`status = $${params.length}`);
  }
  if (options.query && options.query.trim()) {
    const q = `%${options.query.trim().toLowerCase()}%`;
    params.push(q, q, q);
    where.push(`(LOWER(name) LIKE $${params.length - 2} OR LOWER(email) LIKE $${params.length - 1} OR phone LIKE $${params.length})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  let biometricVerifiedSql = hasBiometricVerifiedCol
    ? `COALESCE(visitors.biometric_verified, false) as "biometricVerified"`
    : `CASE WHEN EXISTS (
        SELECT 1 FROM analytics_events ae
        WHERE (ae.payload->>'visitor_id') ~ '^[0-9]+$'
        AND (ae.payload->>'visitor_id')::int = visitors.id
        AND ae.name = 'visitor_face_verified'
        AND COALESCE(LOWER(ae.payload->>'is_match'), 'false') = 'true'
      ) THEN true ELSE false END as "biometricVerified"`;
  const biometricVerifiedAtSql = hasBiometricVerifiedAtCol
    ? `visitors.biometric_verified_at as "biometricVerifiedAt"`
    : `NULL::timestamptz as "biometricVerifiedAt"`;
  const visitorCol = verificationCols.has("visitor_id")
    ? "vl.visitor_id"
    : verificationCols.has("visitorId")
    ? 'vl."visitorId"'
    : null;
  const matchCol = verificationCols.has("is_match")
    ? "vl.is_match"
    : verificationCols.has("isMatch")
    ? 'vl."isMatch"'
    : null;

  if (!hasBiometricVerifiedCol && visitorCol && matchCol) {
    biometricVerifiedSql = `CASE WHEN (
        EXISTS (
          SELECT 1 FROM analytics_events ae
          WHERE (ae.payload->>'visitor_id') ~ '^[0-9]+$'
          AND (ae.payload->>'visitor_id')::int = visitors.id
          AND ae.name = 'visitor_face_verified'
          AND COALESCE(LOWER(ae.payload->>'is_match'), 'false') = 'true'
        )
        OR EXISTS (
          SELECT 1 FROM verification_logs vl
          WHERE ${visitorCol} = visitors.id
          AND ${matchCol} = true
        )
      ) THEN true ELSE false END as "biometricVerified"`;
  }

  const countSql = `SELECT COUNT(*)::int as total FROM visitors ${whereSql}`;
  const listSql = `SELECT id, name, email, phone, purpose, status, qr_token as "qrToken",
            checked_in_at as "checkedInAt", checked_out_at as "checkedOutAt",
            created_at as "createdAt", updated_at as "updatedAt",
            ${biometricVerifiedAtSql},
            CASE WHEN EXISTS (
              SELECT 1 FROM analytics_events ae
              WHERE (ae.payload->>'visitor_id') ~ '^[0-9]+$'
              AND (ae.payload->>'visitor_id')::int = visitors.id
              AND ae.name = 'visitor_face_captured'
            ) THEN true ELSE false END as "biometricEnrolled",
            ${biometricVerifiedSql}
     FROM visitors
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

  const [countResult, listResult] = await Promise.all([
    pool.query(countSql, params),
    pool.query(listSql, [...params, limit, offset]),
  ]);

  return { items: listResult.rows as Visitor[], total: countResult.rows[0].total as number, page, limit };
}

export async function findVisitorByQrToken(qrToken: string): Promise<Visitor | null> {
  const result = await pool.query(
    `SELECT ${VISITOR_COLUMNS} FROM visitors WHERE qr_token = $1 AND deleted_at IS NULL`,
    [qrToken]
  );

  return (result.rows[0] as Visitor) ?? null;
}

export async function checkInVisitor(qrToken: string): Promise<Visitor | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const checkResult = await client.query(
      `SELECT ${VISITOR_COLUMNS}
       FROM visitors
       WHERE qr_token = $1 AND deleted_at IS NULL
       FOR UPDATE`,
      [qrToken]
    );

    const existingVisitor = checkResult.rows[0] as Visitor | undefined;
    if (!existingVisitor) {
      await client.query("ROLLBACK");
      return null;
    }

    if (existingVisitor.status === "checked_in") {
      throw new HttpError(409, "Visitor is already checked in.");
    }
    if (existingVisitor.status === "checked_out") {
      throw new HttpError(409, "This visit is already completed. Please register a new visit.");
    }

    const result = await client.query(
      `UPDATE visitors
       SET status = 'checked_in', checked_in_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${VISITOR_COLUMNS}`,
      [existingVisitor.id]
    );

    const visitor = result.rows[0] as Visitor;
    await recordLedgerEntryWithClient(client, visitor, "checked_in");
    await client.query("COMMIT");

    await recordEvent("visitor_check_in", { visitor_id: visitor.id });
    return visitor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function checkOutVisitor(qrToken: string): Promise<Visitor | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const checkResult = await client.query(
      `SELECT ${VISITOR_COLUMNS}
       FROM visitors
       WHERE qr_token = $1 AND deleted_at IS NULL
       FOR UPDATE`,
      [qrToken]
    );

    const existingVisitor = checkResult.rows[0] as Visitor | undefined;
    if (!existingVisitor) {
      await client.query("ROLLBACK");
      return null;
    }

    if (existingVisitor.status === "registered") {
      throw new HttpError(409, "Visitor has not checked in yet.");
    }
    if (existingVisitor.status === "checked_out") {
      throw new HttpError(409, "Visitor is already checked out.");
    }

    const result = await client.query(
      `UPDATE visitors
       SET status = 'checked_out', checked_out_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${VISITOR_COLUMNS}`,
      [existingVisitor.id]
    );

    const visitor = result.rows[0] as Visitor;
    await recordLedgerEntryWithClient(client, visitor, "checked_out");
    await client.query("COMMIT");

    await recordEvent("visitor_check_out", { visitor_id: visitor.id });
    return visitor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function deleteVisitor(id: number): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const visitorResult = await client.query(
      `SELECT ${VISITOR_COLUMNS} FROM visitors WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id]
    );
    const visitor = visitorResult.rows[0] as Visitor | undefined;
    if (!visitor) {
      await client.query("ROLLBACK");
      return false;
    }

    // Soft delete keeps the audit ledger link intact.
    const result = await client.query(
      `UPDATE visitors SET deleted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    );

    if (result.rowCount === 0) {
      await client.query("ROLLBACK");
      return false;
    }

    await recordLedgerEntryWithClient(client, visitor, "deleted");
    await client.query("COMMIT");

    await recordEvent("visitor_deleted", { visitor_id: visitor.id });
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function getLedger(page = 1, limit = 100): Promise<{ items: LedgerEntry[]; total: number; page: number; limit: number }> {
  const safeLimit = Math.min(200, Math.max(1, limit));
  const offset = (Math.max(1, page) - 1) * safeLimit;
  const [count, list] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int as total FROM audit_ledger`),
    pool.query(
      `SELECT visitor_id as "visitorId", event, hash, created_at as "createdAt"
       FROM audit_ledger
       ORDER BY created_at DESC, id DESC
       LIMIT $1 OFFSET $2`,
      [safeLimit, offset]
    ),
  ]);
  return { items: list.rows as LedgerEntry[], total: count.rows[0].total as number, page: Math.max(1, page), limit: safeLimit };
}

export async function verifyLedgerLinks(): Promise<{ ok: boolean; issues: Array<{ visitorId: number; index: number; message: string }> }> {
  try {
    const res = await pool.query(
      `SELECT visitor_id as "visitorId", event, payload, hash, prev_hash as "prevHash", created_at as "createdAt"
       FROM audit_ledger
       ORDER BY visitor_id, created_at, id`
    );

    const issues: Array<{ visitorId: number; index: number; message: string }> = [];
    const lastHashByVisitor = new Map<number, string>();
    const indexByVisitor = new Map<number, number>();

    for (const row of res.rows) {
      const visitorId = Number(row.visitorId);
      const index = indexByVisitor.get(visitorId) ?? 0;
      const expectedPrev = lastHashByVisitor.get(visitorId) ?? "";
      const storedPrev = row.prevHash ?? "";

      if (storedPrev !== expectedPrev) {
        issues.push({ visitorId, index, message: "prev_hash does not match previous hash" });
      }

      if (!row.payload) {
        issues.push({ visitorId, index, message: "missing event payload; hash cannot be verified" });
      } else {
        const recomputed = createHash("sha256")
          .update(JSON.stringify({ prevHash: row.prevHash ?? null, current: row.payload }))
          .digest("hex");
        if (recomputed !== row.hash) {
          issues.push({ visitorId, index, message: "hash does not match stored payload" });
        }
      }

      lastHashByVisitor.set(visitorId, row.hash);
      indexByVisitor.set(visitorId, index + 1);
    }

    return { ok: issues.length === 0, issues };
  } catch (e) {
    return { ok: false, issues: [{ visitorId: -1, index: -1, message: (e as any)?.message || "verification failed" }] };
  }
}

export interface AuditReport {
  ok: boolean;
  totalEntries: number;
  chainIntegrity: { ok: boolean; issues: Array<{ visitorId: number; index: number; message: string }> };
  visitorsSuspicious: Array<{ visitorId: number; entryCount: number; tamperedEntries: number }>;
  lastVerified: string;
}

export async function generateAuditReport(): Promise<AuditReport> {
  try {
    const countRes = await pool.query(`SELECT COUNT(*)::int as total FROM audit_ledger`);
    const totalEntries = countRes.rows[0]?.total || 0;
    const chainIntegrity = await verifyLedgerLinks();

    const perVisitor = new Map<number, number>();
    for (const issue of chainIntegrity.issues) {
      if (issue.visitorId > 0) {
        perVisitor.set(issue.visitorId, (perVisitor.get(issue.visitorId) ?? 0) + 1);
      }
    }

    const visitorsSuspicious = Array.from(perVisitor.entries()).map(([visitorId, tamperedEntries]) => ({
      visitorId,
      entryCount: tamperedEntries,
      tamperedEntries,
    }));

    return {
      ok: chainIntegrity.ok && visitorsSuspicious.length === 0,
      totalEntries,
      chainIntegrity,
      visitorsSuspicious,
      lastVerified: new Date().toISOString(),
    };
  } catch (e) {
    return {
      ok: false,
      totalEntries: 0,
      chainIntegrity: { ok: false, issues: [{ visitorId: -1, index: -1, message: (e as any)?.message || "report generation failed" }] },
      visitorsSuspicious: [],
      lastVerified: new Date().toISOString(),
    };
  }
}

export async function getVisitorStats(): Promise<{
  total: number;
  registered: number;
  checkedIn: number;
  checkedOut: number;
  todayTotal: number;
  todayCheckedIn: number;
}> {
  const result = await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status = 'registered')::int AS registered,
      COUNT(*) FILTER (WHERE status = 'checked_in')::int AS "checkedIn",
      COUNT(*) FILTER (WHERE status = 'checked_out')::int AS "checkedOut",
      COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS "todayTotal",
      COUNT(*) FILTER (WHERE status = 'checked_in' AND checked_in_at >= CURRENT_DATE)::int AS "todayCheckedIn"
    FROM visitors
    WHERE deleted_at IS NULL
  `);
  return result.rows[0];
}

export async function exportVisitorsCsv(status?: string): Promise<string> {
  const params: any[] = [];
  const where: string[] = ["deleted_at IS NULL"];
  if (status && status !== "all") {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;

  const result = await pool.query(
    `SELECT id, name, email, phone, purpose, status,
            checked_in_at, checked_out_at, created_at
     FROM visitors ${whereSql}
     ORDER BY created_at DESC`,
    params
  );

  const header = "ID,Name,Email,Phone,Purpose,Status,Checked In,Checked Out,Registered At";
  const rows = result.rows.map((r: any) => {
    // Escape for CSV: wrap in quotes & double-escape internal quotes
    // Also prefix formulas with single-quote to prevent CSV injection in spreadsheet apps
    const escape = (val: string) => {
      const safe = (val ?? "").replace(/"/g, '""');
      // Prevent CSV injection: prefix formula-start chars with a single quote
      const sanitized = /^[=+\-@\t\r]/.test(safe) ? `'${safe}` : safe;
      return `"${sanitized}"`;
    };
    return [
      r.id,
      escape(r.name),
      escape(r.email),
      escape(r.phone),
      escape(r.purpose),
      r.status,
      r.checked_in_at ? new Date(r.checked_in_at).toISOString() : "",
      r.checked_out_at ? new Date(r.checked_out_at).toISOString() : "",
      new Date(r.created_at).toISOString(),
    ].join(",");
  });

  return [header, ...rows].join("\n");
}

/**
 * Core ledger recording logic that accepts a queryable (pool or transaction client).
 */
async function recordLedgerEntryImpl(
  queryable: { query: (sql: string, params: any[]) => Promise<any> },
  visitor: Visitor,
  event: LedgerEvent
): Promise<void> {
  const payload = JSON.stringify({
    id: visitor.id,
    status: visitor.status,
    qrToken: visitor.qrToken,
    event,
    timestamp: new Date().toISOString(),
  });

  const prevResult = await queryable.query(
    `SELECT hash FROM audit_ledger WHERE visitor_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [visitor.id]
  );
  const prevHash: string | null = prevResult.rows[0]?.hash ?? null;

  const hash = createHash("sha256")
    .update(JSON.stringify({ prevHash, current: payload }))
    .digest("hex");

  await queryable.query(
    `INSERT INTO audit_ledger (visitor_id, hash, prev_hash, event, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [visitor.id, hash, prevHash, event, payload]
  );
}

/** Record a ledger entry using a specific transaction client */
async function recordLedgerEntryWithClient(
  client: { query: (sql: string, params: any[]) => Promise<any> },
  visitor: Visitor,
  event: LedgerEvent
): Promise<void> {
  return recordLedgerEntryImpl(client, visitor, event);
}
