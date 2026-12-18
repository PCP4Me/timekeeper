/** Entry window, month lock and catalog checks shared by time and expense routes. */
import type { AppUser } from '../types';
import type { Settings } from './settings';
import { fail } from './http';
import { addDays, localToday, monthOf } from './time';

export async function isMonthClosed(db: D1Database, month: string): Promise<boolean> {
  const row = await db.prepare('SELECT status FROM periods WHERE month = ?').bind(month).first<{ status: string }>();
  return row?.status === 'closed';
}

export async function hasUnlock(db: D1Database, userId: number, date: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM unlocks WHERE user_id = ? AND work_date = ? AND expires_at > ? LIMIT 1')
    .bind(userId, date, new Date().toISOString())
    .first();
  return !!row;
}

/**
 * Can `actor` write a record dated `date` that belongs to `ownerId`?
 * - Nobody writes into a closed month (admins reopen it first).
 * - Contractors write only their own records, no later than today, and no earlier than the
 *   entry window unless an admin unlocked that date for them.
 */
export async function assertCanWriteDate(
  db: D1Database,
  actor: AppUser,
  ownerId: number,
  date: string,
  settings: Settings,
): Promise<void> {
  if (await isMonthClosed(db, monthOf(date))) {
    fail(409, `${monthOf(date)} is closed. An admin has to reopen the month before it can change.`);
  }
  const bill = await db
    .prepare("SELECT status FROM contractor_bills WHERE user_id = ? AND month = ? AND status IN ('submitted', 'approved')")
    .bind(ownerId, monthOf(date))
    .first<{ status: string }>();
  if (bill) {
    fail(409, actor.id === ownerId
      ? `Your bill for ${monthOf(date)} is in, so that month is locked. Ask Marc or Erin to send it back if something needs to change.`
      : `This person's bill for ${monthOf(date)} is ${bill.status}. Send it back from Month end first, so the bill and the time stay the same.`);
  }
  if (actor.role === 'admin') return;
  if (ownerId !== actor.id) fail(403, 'You can only change your own entries');
  const today = localToday(settings.timezone);
  if (date > today) fail(422, 'Entries cannot be dated in the future');
  const earliest = addDays(today, -settings.entry_window_days);
  if (date < earliest && !(await hasUnlock(db, actor.id, date))) {
    fail(
      403,
      `Entries older than ${settings.entry_window_days} days are locked. Ask Marc or Erin to unlock ${date} for you.`,
    );
  }
}

/** Check that the engagement, work type and task are active and belong together. */
export async function assertValidCombo(
  db: D1Database,
  engagementId: number,
  workTypeId: number,
  taskId: number,
): Promise<void> {
  const row = await db
    .prepare(
      `SELECT e.active AS e_active, c.active AS c_active, w.active AS w_active, t.active AS t_active,
              t.work_type_id AS t_wt,
              (SELECT COUNT(*) FROM engagement_work_types WHERE engagement_id = e.id) AS ewt_count,
              (SELECT COUNT(*) FROM engagement_work_types WHERE engagement_id = e.id AND work_type_id = w.id) AS ewt_match
         FROM engagements e
         JOIN clients c ON c.id = e.client_id
         JOIN work_types w ON w.id = ?
         JOIN tasks t ON t.id = ?
        WHERE e.id = ?`,
    )
    .bind(workTypeId, taskId, engagementId)
    .first<{ e_active: number; c_active: number; w_active: number; t_active: number; t_wt: number; ewt_count: number; ewt_match: number }>();
  if (!row) fail(422, 'Pick a client, engagement, work type and task');
  if (!row.e_active || !row.c_active) fail(422, 'That client or engagement is no longer active');
  if (!row.w_active || !row.t_active) fail(422, 'That work type or task is no longer active');
  if (row.t_wt !== workTypeId) fail(422, 'That task does not belong to the chosen work type');
  if (row.ewt_count > 0 && row.ewt_match === 0) fail(422, 'That work type is not offered on this engagement');
}

export async function assertActiveEngagement(db: D1Database, engagementId: number): Promise<void> {
  const row = await db
    .prepare('SELECT e.active AS e, c.active AS c FROM engagements e JOIN clients c ON c.id = e.client_id WHERE e.id = ?')
    .bind(engagementId)
    .first<{ e: number; c: number }>();
  if (!row) fail(422, 'Unknown engagement');
  if (!row.e || !row.c) fail(422, 'That client or engagement is no longer active');
}
