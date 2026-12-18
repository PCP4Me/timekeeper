-- Effective dates on rates. A rate applies to work dated on or after effective_from;
-- '' means "from the start". When a contract changes, add a new row with the new start
-- date and the old rate keeps covering earlier work.

CREATE TABLE pay_rates_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  engagement_id    INTEGER REFERENCES engagements(id),
  rate_cents       INTEGER NOT NULL,
  effective_from   TEXT    NOT NULL DEFAULT ''
);
INSERT INTO pay_rates_new (id, user_id, client_id, engagement_id, rate_cents, effective_from)
  SELECT id, user_id, client_id, engagement_id, rate_cents, '' FROM pay_rates;
DROP TABLE pay_rates;
ALTER TABLE pay_rates_new RENAME TO pay_rates;
CREATE UNIQUE INDEX idx_pay_rates_client_level ON pay_rates(user_id, client_id, effective_from) WHERE engagement_id IS NULL;
CREATE UNIQUE INDEX idx_pay_rates_eng_level ON pay_rates(user_id, client_id, engagement_id, effective_from) WHERE engagement_id IS NOT NULL;

CREATE TABLE bill_rates_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  engagement_id    INTEGER REFERENCES engagements(id),
  rate_cents       INTEGER NOT NULL,
  effective_from   TEXT    NOT NULL DEFAULT ''
);
INSERT INTO bill_rates_new (id, user_id, client_id, engagement_id, rate_cents, effective_from)
  SELECT id, user_id, client_id, engagement_id, rate_cents, '' FROM bill_rates;
DROP TABLE bill_rates;
ALTER TABLE bill_rates_new RENAME TO bill_rates;
CREATE UNIQUE INDEX idx_bill_rates_client_level ON bill_rates(user_id, client_id, effective_from) WHERE engagement_id IS NULL;
CREATE UNIQUE INDEX idx_bill_rates_eng_level ON bill_rates(user_id, client_id, engagement_id, effective_from) WHERE engagement_id IS NOT NULL;

-- Dated changes to a person's default (all-clients) pay rate. users.default_pay_rate_cents
-- stays as the rate from the start.
CREATE TABLE default_pay_rates (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  effective_from   TEXT    NOT NULL,
  rate_cents       INTEGER NOT NULL,
  UNIQUE (user_id, effective_from)
);

-- Roles (Team Lead, Senior Consultant, Analyst; admins can add more). A person holds one role
-- at a time, with a start date, so a promotion changes their rates from that date.
CREATE TABLE roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  active      INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0
);
INSERT INTO roles (name, sort_order) VALUES ('Team Lead', 1), ('Senior Consultant', 2), ('Analyst', 3);

-- role_id NULL means "no role from this date".
CREATE TABLE user_roles (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  role_id         INTEGER REFERENCES roles(id),
  effective_from  TEXT    NOT NULL DEFAULT '',
  UNIQUE (user_id, effective_from)
);

-- Rate card per role, for every client (client_id NULL) or one client, with a start date.
-- A person's own rates always win over their role's.
CREATE TABLE role_rates (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id         INTEGER NOT NULL REFERENCES roles(id),
  kind            TEXT    NOT NULL CHECK (kind IN ('pay', 'bill')),
  client_id       INTEGER REFERENCES clients(id),
  rate_cents      INTEGER NOT NULL,
  effective_from  TEXT    NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX idx_role_rates_all ON role_rates(role_id, kind, effective_from) WHERE client_id IS NULL;
CREATE UNIQUE INDEX idx_role_rates_client ON role_rates(role_id, kind, client_id, effective_from) WHERE client_id IS NOT NULL;
