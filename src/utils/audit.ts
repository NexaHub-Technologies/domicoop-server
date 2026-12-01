import { sql, type Db } from "../lib/db";

/**
 * Append to audit_log. Never throws: an audit write failing must not undo or
 * fail the action it records. (The Supabase client returned errors instead of
 * throwing, and callers never checked them, so this keeps that behaviour,
 * but logs the failure.)
 *
 * Inside a transaction a failed statement aborts the whole transaction even
 * when the error is caught, so there the insert runs in a savepoint and only
 * the audit row is lost.
 */
export async function writeAuditLog(
  payload: {
    actor_id: string;
    action: string;
    entity: string;
    entity_id?: string;
    metadata?: Record<string, unknown>;
  },
  db: Db = sql,
) {
  const insert = (q: Db) => q`
    INSERT INTO audit_log (actor_id, action, entity, entity_id, metadata)
    VALUES (${payload.actor_id}, ${payload.action}, ${payload.entity},
            ${payload.entity_id ?? null}, ${q.json((payload.metadata ?? {}) as never)})
  `;
  try {
    if ("savepoint" in db) await db.savepoint((sp) => insert(sp));
    else await insert(db);
  } catch (error) {
    console.error(
      `[Audit] Failed to record ${payload.action} on ${payload.entity}:`,
      (error as Error).message,
    );
  }
}
