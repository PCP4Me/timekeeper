-- Work types Marc chose on 2026-12-17 for the MinuteDock tasks (MinuteDock had none):
--   Client Delivery: the day-to-day work, plus a new "Contract Review" task.
--   Business Development: RFP and Statement of Work, non-billable from now on.
--   Internal / Non-billable: the Non-billable task.
-- "Document Review/Analysis/Edits" is retired in favor of Research; its past entries keep
-- their task. Tasks someone already mapped by hand are left where they are. Past entries
-- keep their billable flags; the flags only set the default for new time.

INSERT OR IGNORE INTO work_types (name, active) VALUES ('Client Delivery', 1), ('Business Development', 1), ('Internal / Non-billable', 1);

-- Engagements that limit their work types get the new ones too.
INSERT OR IGNORE INTO engagement_work_types (engagement_id, work_type_id)
SELECT e.id, w.id FROM engagements e JOIN work_types w ON w.name IN ('Client Delivery', 'Business Development', 'Internal / Non-billable')
 WHERE EXISTS (SELECT 1 FROM engagement_work_types x WHERE x.engagement_id = e.id);

CREATE TABLE _md_task_work_type (task TEXT PRIMARY KEY COLLATE NOCASE, work_type TEXT NOT NULL);
INSERT INTO _md_task_work_type (task, work_type) VALUES
  ('Consultation', 'Client Delivery'),
  ('Document Review/Analysis/Edits', 'Client Delivery'),
  ('Email(s)', 'Client Delivery'),
  ('Meeting(s)', 'Client Delivery'),
  ('Telephone Call(s)', 'Client Delivery'),
  ('Planning', 'Client Delivery'),
  ('Preparation', 'Client Delivery'),
  ('Presentation', 'Client Delivery'),
  ('Research', 'Client Delivery'),
  ('Project Management', 'Client Delivery'),
  ('RFP', 'Business Development'),
  ('Statement of Work (SOW)', 'Business Development'),
  ('Non-billable', 'Internal / Non-billable');

-- Imported tasks still sit under "Unmapped (MinuteDock)". Entries with two tags became
-- "A + B" and follow their first tag. Anything not in the list goes to Client Delivery.
UPDATE tasks SET work_type_id = (
  SELECT w.id FROM work_types w WHERE w.name = COALESCE(
    (SELECT m.work_type FROM _md_task_work_type m WHERE m.task = tasks.name),
    (SELECT m.work_type FROM _md_task_work_type m WHERE m.task = CASE WHEN instr(tasks.name, ' + ') > 0 THEN substr(tasks.name, 1, instr(tasks.name, ' + ') - 1) END),
    'Client Delivery'))
WHERE work_type_id = (SELECT id FROM work_types WHERE name = 'Unmapped (MinuteDock)')
  AND NOT EXISTS (
    SELECT 1 FROM tasks t2 WHERE t2.name = tasks.name COLLATE NOCASE AND t2.id <> tasks.id
       AND t2.work_type_id = (SELECT w.id FROM work_types w WHERE w.name = COALESCE(
         (SELECT m.work_type FROM _md_task_work_type m WHERE m.task = tasks.name),
         (SELECT m.work_type FROM _md_task_work_type m WHERE m.task = CASE WHEN instr(tasks.name, ' + ') > 0 THEN substr(tasks.name, 1, instr(tasks.name, ' + ') - 1) END),
         'Client Delivery')));

-- Entries follow their task's work type.
UPDATE time_entries SET work_type_id = (SELECT t.work_type_id FROM tasks t WHERE t.id = time_entries.task_id)
 WHERE work_type_id = (SELECT id FROM work_types WHERE name = 'Unmapped (MinuteDock)');

-- So a later MinuteDock import files these tasks in the same place.
UPDATE import_task_map SET work_type_id = (
  SELECT t.work_type_id FROM tasks t WHERE t.name = import_task_map.md_task_name COLLATE NOCASE
     AND t.work_type_id <> COALESCE((SELECT id FROM work_types WHERE name = 'Unmapped (MinuteDock)'), -1)
   ORDER BY t.id LIMIT 1)
WHERE work_type_id IS NULL;

DROP TABLE _md_task_work_type;

-- New time on these starts out non-billable.
UPDATE tasks SET billable = 0 WHERE name IN ('RFP', 'Statement of Work (SOW)', 'Non-billable') COLLATE NOCASE;

-- Document Review folds into Research for new entries.
UPDATE tasks SET active = 0 WHERE name = 'Document Review/Analysis/Edits' COLLATE NOCASE;

-- History-only tasks: two-tag combinations ("A + B") and "General" (entries MinuteDock had
-- with no task) keep their past entries but aren't offered for new time.
UPDATE tasks SET active = 0
 WHERE instr(name, ' + ') > 0
    OR (name = 'General' AND id IN (SELECT DISTINCT task_id FROM time_entries WHERE source = 'minutedock'));

-- New task.
INSERT OR IGNORE INTO tasks (work_type_id, name, active, billable)
SELECT id, 'Contract Review', 1, 1 FROM work_types WHERE name = 'Client Delivery';
