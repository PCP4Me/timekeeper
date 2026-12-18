/**
 * Tidies imported MinuteDock time that hasn't been billed yet. Billed history is left alone.
 *  - Entries with no MinuteDock task ("General") on a non-billable client (Sevenya/
 *    Administrative) or the Client Billing or New Business engagements go to Internal /
 *    Non-billable. Engagement billable flags aren't used: retainers like Queen's Managed Care
 *    are non-billable per hour but are still client work.
 *  - Two-tag tasks ("Email(s) + Document Review/Analysis/Edits") become their first tag's
 *    task; Document Review/Analysis/Edits was folded into Research.
 * Kept as plain SQL so migration 0010 runs the same statements on existing data.
 */
export const TIDY_IMPORT_SQL: string[] = [
  `INSERT INTO tasks (work_type_id, name, active, billable)
   SELECT w.id, 'Non-billable', 1, 0 FROM work_types w
    WHERE w.name = 'Internal / Non-billable'
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.work_type_id = w.id AND t.name = 'Non-billable' COLLATE NOCASE)`,
  `UPDATE time_entries
      SET work_type_id = (SELECT id FROM work_types WHERE name = 'Internal / Non-billable'),
          task_id = (SELECT t.id FROM tasks t JOIN work_types w ON w.id = t.work_type_id
                      WHERE w.name = 'Internal / Non-billable' AND t.name = 'Non-billable' COLLATE NOCASE
                      ORDER BY t.active DESC, t.id LIMIT 1),
          billable = 0
    WHERE source = 'minutedock' AND status = 'open' AND invoice_id IS NULL
      AND task_id IN (SELECT id FROM tasks WHERE name = 'General')
      AND engagement_id IN (SELECT e.id FROM engagements e JOIN clients c ON c.id = e.client_id
                             WHERE c.billable = 0 OR e.name IN ('Client Billing', 'New Business') COLLATE NOCASE)`,
  `UPDATE time_entries
      SET task_id = (SELECT t.id FROM tasks t, tasks old
                      WHERE old.id = time_entries.task_id AND instr(t.name, ' + ') = 0
                        AND t.name = CASE substr(old.name, 1, instr(old.name, ' + ') - 1)
                                       WHEN 'Document Review/Analysis/Edits' THEN 'Research'
                                       ELSE substr(old.name, 1, instr(old.name, ' + ') - 1) END COLLATE NOCASE
                      ORDER BY t.active DESC, t.id LIMIT 1)
    WHERE source = 'minutedock' AND status = 'open' AND invoice_id IS NULL
      AND task_id IN (SELECT id FROM tasks WHERE instr(name, ' + ') > 0)
      AND EXISTS (SELECT 1 FROM tasks t, tasks old
                   WHERE old.id = time_entries.task_id AND instr(t.name, ' + ') = 0
                     AND t.name = CASE substr(old.name, 1, instr(old.name, ' + ') - 1)
                                    WHEN 'Document Review/Analysis/Edits' THEN 'Research'
                                    ELSE substr(old.name, 1, instr(old.name, ' + ') - 1) END COLLATE NOCASE)`,
  `UPDATE time_entries SET work_type_id = (SELECT t.work_type_id FROM tasks t WHERE t.id = time_entries.task_id)
    WHERE source = 'minutedock' AND status = 'open' AND invoice_id IS NULL
      AND work_type_id <> (SELECT t.work_type_id FROM tasks t WHERE t.id = time_entries.task_id)`,
];

export async function tidyImports(db: D1Database): Promise<void> {
  await db.batch(TIDY_IMPORT_SQL.map((s) => db.prepare(s)));
}
