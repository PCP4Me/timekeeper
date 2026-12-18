-- Email domains that point to a client, so an Outlook meeting with people from that
-- domain can suggest the client. Seeded from billing emails, learned from logged meetings,
-- and editable by admins. The client with the most hits for a domain wins.
CREATE TABLE client_domains (
  domain      TEXT    NOT NULL COLLATE NOCASE,
  client_id   INTEGER NOT NULL REFERENCES clients(id),
  source      TEXT    NOT NULL CHECK (source IN ('billing', 'learned', 'manual')),
  hits        INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (domain, client_id)
);
