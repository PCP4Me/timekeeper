-- Sevenya/Administrative is internal time: never billed to a client.
UPDATE clients SET billable = 0 WHERE name = 'Sevenya/Administrative';
UPDATE engagements SET billable = 0 WHERE client_id = (SELECT id FROM clients WHERE name = 'Sevenya/Administrative');
UPDATE time_entries SET billable = 0
 WHERE status = 'open' AND invoice_id IS NULL
   AND engagement_id IN (SELECT e.id FROM engagements e JOIN clients c ON c.id = e.client_id WHERE c.name = 'Sevenya/Administrative');
