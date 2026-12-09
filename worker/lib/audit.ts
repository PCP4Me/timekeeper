/** Append-only audit trail for entries, rates, periods and settings. */

export function auditStmt(
  db: D1Database,
  userId: number | null,
  action: string,
  entity: string,
  entityId: string | number | null,
  before: unknown,
  after: unknown,
  reason?: string | null,
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(
      userId,
      action,
      entity,
      entityId === null ? null : String(entityId),
      before === undefined || before === null ? null : JSON.stringify(before),
      after === undefined || after === null ? null : JSON.stringify(after),
      reason ?? null,
    );
}

export async function audit(
  db: D1Database,
  userId: number | null,
  action: string,
  entity: string,
  entityId: string | number | null,
  before: unknown,
  after: unknown,
  reason?: string | null,
): Promise<void> {
  await auditStmt(db, userId, action, entity, entityId, before, after, reason).run();
}
