-- Marc, 2026-12-18: reminders go out Monday 8 AM ET, only to people with Outlook meetings
-- the week before (and fewer hours logged than those meetings). Replace the old daily 4:30 PM
-- defaults; anything Marc had customized is left alone.
UPDATE settings SET value = '"08:00"' WHERE key = 'reminder_time' AND value = '"16:30"';
UPDATE settings SET value = '[1]' WHERE key = 'reminder_days' AND value = '[1,2,3,4,5]';
UPDATE settings SET value = '"Timekeeper: last week has meetings without time logged"'
 WHERE key = 'reminder_subject' AND value = '"Timekeeper: no time logged today"';
UPDATE settings SET value = '"Hi {first_name}, your calendar shows {meetings} meetings ({meeting_hours} hours) from {week}, and Timekeeper has {logged_hours} hours logged for that week. Please log your time so we can keep an eye on budgets.\n\nEntries more than {window_days} days old lock automatically."'
 WHERE key = 'reminder_body' AND substr(value, 1, 45) = substr('"Hi {first_name}, there''s nothing in Timekeeper for today', 1, 45);
