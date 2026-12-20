-- A plain "Non-billable" task under Business Development, so New Business time on
-- Sevenya/Administrative defaults to Business Development / Non-billable.
INSERT INTO tasks (work_type_id, name, active, billable)
SELECT w.id, 'Non-billable', 1, 0 FROM work_types w
 WHERE w.name = 'Business Development'
   AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.work_type_id = w.id AND t.name = 'Non-billable');
