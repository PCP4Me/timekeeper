-- Marc 12/20: no reminder emails until the first week of January 2027 (first send Monday Jan 4).
INSERT OR REPLACE INTO settings (key, value) VALUES ('reminders_paused_until', '"2027-01-04"');
