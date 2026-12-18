-- Tidy unbilled imported MinuteDock time (see worker/lib/tidyImports.ts). Billed history is untouched.
INSERT INTO tasks (work_type_id, name, active, billable)
   SELECT w.id, 'Non-billable', 1, 0 FROM work_types w
    WHERE w.name = 'Internal / Non-billable'
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.work_type_id = w.id AND t.name = 'Non-billable' COLLATE NOCASE);

UPDATE time_entries
      SET work_type_id = (SELECT id FROM work_types WHERE name = 'Internal / Non-billable'),
          task_id = (SELECT t.id FROM tasks t JOIN work_types w ON w.id = t.work_type_id
                      WHERE w.name = 'Internal / Non-billable' AND t.name = 'Non-billable' COLLATE NOCASE
                      ORDER BY t.active DESC, t.id LIMIT 1),
          billable = 0
    WHERE source = 'minutedock' AND status = 'open' AND invoice_id IS NULL
      AND task_id IN (SELECT id FROM tasks WHERE name = 'General')
      AND engagement_id IN (SELECT e.id FROM engagements e JOIN clients c ON c.id = e.client_id
                             WHERE c.billable = 0 OR e.name IN ('Client Billing', 'New Business') COLLATE NOCASE);

UPDATE time_entries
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
                                    ELSE substr(old.name, 1, instr(old.name, ' + ') - 1) END COLLATE NOCASE);

UPDATE time_entries SET work_type_id = (SELECT t.work_type_id FROM tasks t WHERE t.id = time_entries.task_id)
    WHERE source = 'minutedock' AND status = 'open' AND invoice_id IS NULL
      AND work_type_id <> (SELECT t.work_type_id FROM tasks t WHERE t.id = time_entries.task_id);
