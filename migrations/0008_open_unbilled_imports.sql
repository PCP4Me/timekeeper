-- MinuteDock entries were all imported as "billed". Only months MinuteDock already invoiced
-- (the closed history months) are. Entries in open months, like December 2026, go back to
-- open so they can be edited and land on the next invoice run.
UPDATE time_entries SET status = 'open'
 WHERE source = 'minutedock' AND status = 'billed' AND invoice_id IS NULL
   AND substr(work_date, 1, 7) NOT IN (SELECT month FROM periods WHERE status = 'closed');
