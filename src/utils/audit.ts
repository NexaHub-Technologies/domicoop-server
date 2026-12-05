import { sql, type Db } from "../lib/db";

/**
 * Append to audit_log.
 *
 * Inside a transaction a failure is thrown, so the action is undone too: if
 * it cannot be logged, it does not happen. Use that for anything about money
 * or power. Outside a transaction the action is already done, so a failure is
 * only reported.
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
  try {
    await db`
      INSERT INTO audit_log (actor_id, action, entity, entity_id, metadata)
      VALUES (${payload.actor_id}, ${payload.action}, ${payload.entity},
              ${payload.entity_id ?? null}, ${db.json((payload.metadata ?? {}) as never)})
    `;
  } catch (error) {
    if ("savepoint" in db) throw error;
    console.error(
      `[Audit] Failed to record ${payload.action} on ${payload.entity}:`,
      (error as Error).message,
    );
  }
}
