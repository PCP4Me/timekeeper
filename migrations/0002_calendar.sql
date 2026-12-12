-- Calendar to timesheet: link entries to the Outlook meeting they came from, and remember
-- which client/engagement/task each recurring meeting (or repeated meeting title) belongs to.

ALTER TABLE time_entries ADD COLUMN calendar_event_id TEXT;
CREATE UNIQUE INDEX idx_time_calendar_event ON time_entries(user_id, calendar_event_id) WHERE calendar_event_id IS NOT NULL;

CREATE TABLE calendar_mappings (
  user_id        INTEGER NOT NULL REFERENCES users(id),
  match_key      TEXT    NOT NULL,              -- "series:<seriesMasterId>" or "subject:<normalized subject>"
  engagement_id  INTEGER NOT NULL REFERENCES engagements(id),
  work_type_id   INTEGER NOT NULL REFERENCES work_types(id),
  task_id        INTEGER NOT NULL REFERENCES tasks(id),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, match_key)
);
