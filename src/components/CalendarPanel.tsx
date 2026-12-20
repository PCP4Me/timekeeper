/**
 * The day's Outlook meetings beside the entry form. A remembered meeting logs in one click;
 * any other meeting opens a short form, and the choice is remembered for next time.
 */
import { useState } from 'react';
import { api, qs } from '../api';
import { useApp } from '../state';
import type { CalendarEvent } from '../types';
import { EntryPicker, emptyPick, pickComplete, withDefaults, type Pick } from './EntryPicker';
import { Badge, Button, Card, Checkbox, Empty, ErrorNote, Field, Input, Modal, Spinner, Textarea, cx, useAction, useLoad } from './ui';
import { addDays, hm, niceDate } from '../format';

interface CalendarResponse { configured: boolean; date: string; events: CalendarEvent[]; error?: string }

export function CalendarPanel({ refresh, onLogged }: { refresh: number; onLogged: () => void }) {
  const { me, isAdmin } = useApp();
  const [date, setDate] = useState(me.today);
  const [data, error, reload, loading] = useLoad(() => api.get<CalendarResponse>(`/calendar${qs({ date })}`), [date, refresh]);
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  const { run } = useAction();
  const [busyId, setBusyId] = useState<string | null>(null);

  const quickLog = (ev: CalendarEvent) => {
    const s = ev.suggestion!;
    setBusyId(ev.id);
    run(async () => {
      await api.post('/time', {
        work_date: ev.date, start_time: ev.start_time, end_time: ev.end_time,
        engagement_id: s.engagement_id, work_type_id: s.work_type_id, task_id: s.task_id,
        notes: ev.subject, calendar_event_id: ev.id, calendar_series_id: ev.series_id, calendar_subject: ev.subject,
        calendar_domains: ev.domains,
      });
      reload();
      onLogged();
    }, 'Meeting logged').finally(() => setBusyId(null));
  };

  const dayNav = (
    <div className="flex items-center gap-1">
      <Button size="sm" variant="ghost" aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>‹</Button>
      <button className="min-w-24 text-sm font-medium text-stone-700" onClick={() => setDate(me.today)} title="Back to today">
        {date === me.today ? 'Today' : niceDate(date)}
      </button>
      <Button size="sm" variant="ghost" aria-label="Next day" disabled={date >= me.today} onClick={() => setDate(addDays(date, 1))}>›</Button>
    </div>
  );

  let body;
  if (loading && !data) body = <Spinner />;
  else if (error) body = <ErrorNote error={error} />;
  else if (data && !data.configured) {
    body = (
      <p className="text-sm text-stone-500">
        {isAdmin ? 'Outlook is not connected yet. Add the Microsoft Graph secrets to show meetings here.' : 'Outlook meetings will show here once an admin connects Outlook.'}
      </p>
    );
  } else if (data?.error) body = <ErrorNote error={data.error} />;
  else if (!data?.events.length) body = <Empty>No meetings on this day.</Empty>;
  else {
    body = (
      <ul className="-my-1 divide-y divide-stone-100">
        {data.events.map((ev) => (
          <li key={ev.id} className={cx('py-2', ev.logged && 'opacity-60')}>
            <div className="flex items-baseline justify-between gap-2">
              <span className="tabular text-xs text-stone-500">{ev.start_time}–{ev.end_time}</span>
              <span className="tabular text-xs text-stone-500">{hm(ev.minutes)}</span>
            </div>
            <div className="truncate text-sm font-medium text-stone-800" title={ev.subject}>{ev.subject}</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {ev.logged ? (
                <Badge tone="green">✓ Logged {hm(ev.logged.minutes)}</Badge>
              ) : ev.minutes < 1 ? (
                <span className="text-xs text-stone-400">No duration</span>
              ) : ev.suggestion ? (
                <>
                  <span className="max-w-full truncate rounded-full bg-brand-50 px-2 py-0.5 text-xs text-brand-800" title={`${ev.suggestion.client_name} / ${ev.suggestion.engagement_name} / ${ev.suggestion.work_type_name} / ${ev.suggestion.task_name}`}>
                    {ev.suggestion.client_name} · {ev.suggestion.task_name}
                  </span>
                  <Button size="sm" variant="primary" busy={busyId === ev.id} onClick={() => quickLog(ev)}>Log</Button>
                  <Button size="sm" variant="ghost" onClick={() => setOpen(ev)}>Change</Button>
                </>
              ) : (
                <>
                  {ev.client_hint && (
                    <span className="max-w-full truncate rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-800" title={`People from ${ev.client_hint.domain} are in this meeting`}>
                      {ev.client_hint.client_name}? · {ev.client_hint.domain}
                    </span>
                  )}
                  <Button size="sm" onClick={() => setOpen(ev)}>Log…</Button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Card title="Outlook meetings" help="Your Outlook meetings for the day. Click Log on one to turn it into a time entry; the client is guessed from attendees' email domains and the task starts on Meeting(s)." actions={dayNav}>
      {body}
      {open && <LogMeetingModal event={open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reload(); onLogged(); }} />}
    </Card>
  );
}

function LogMeetingModal({ event, onClose, onSaved }: { event: CalendarEvent; onClose: () => void; onSaved: () => void }) {
  const s = event.suggestion;
  const h = event.client_hint;
  const { catalog } = useApp();
  // A remembered pick for this meeting wins; otherwise defaults fill in around the client hint.
  const [pick, setPick] = useState<Pick>(
    s ? { client_id: s.client_id, engagement_id: s.engagement_id, work_type_id: s.work_type_id, task_id: s.task_id }
      : h ? withDefaults({ ...emptyPick, client_id: h.client_id, engagement_id: h.engagement_id }, catalog, true)
      : emptyPick,
  );
  const [start, setStart] = useState(event.start_time);
  const [end, setEnd] = useState(event.end_time);
  const [notes, setNotes] = useState(event.subject);
  const [remember, setRemember] = useState(true);
  const { busy, run } = useAction();

  const save = () =>
    run(async () => {
      await api.post('/time', {
        ...pick, work_date: event.date, start_time: start, end_time: end, notes, remember,
        calendar_event_id: event.id, calendar_series_id: event.series_id, calendar_subject: event.subject,
        calendar_domains: event.domains,
      });
      onSaved();
    }, 'Meeting logged');

  return (
    <Modal open title={`Log “${event.subject}”`} onClose={onClose} wide>
      <div className="space-y-4">
        <p className="text-sm text-stone-500">
          {niceDate(event.date)}{event.organizer ? ` · organized by ${event.organizer}` : ''}
          {!s && h && ` · client suggested from ${h.domain}`}
        </p>
        <EntryPicker value={pick} onChange={setPick} meeting />
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Start"><Input type="time" value={start} onChange={(e) => setStart(e.target.value)} /></Field>
          <Field label="End"><Input type="time" value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
        </div>
        <Field label="Notes" hint="Notes appear on the client's invoice. The meeting title is filled in; add what was decided.">
          <Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <Checkbox
          label={event.series_id ? 'Remember this client and task for this recurring meeting' : 'Remember this client and task for meetings with this title'}
          checked={remember}
          onChange={setRemember}
        />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!pickComplete(pick) || !start || !end} onClick={save}>Log meeting</Button>
        </div>
      </div>
    </Modal>
  );
}
