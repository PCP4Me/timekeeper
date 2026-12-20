-- The MinuteDock import left reminders off for everyone it created. Turn them on for the
-- active team (sending is paused until 2027-01-04 by 0019; per-person off switch is on People).
UPDATE users SET reminders_enabled = 1 WHERE active = 1;
