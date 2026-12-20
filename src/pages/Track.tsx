/** Home screen: timer or manual entry, then the person's recent time with totals. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, qs } from '../api';
import { useApp } from '../state';
import type { Combo, Entry, Timer } from '../types';
import { EntryPicker, emptyPick, pickComplete, type Pick } from '../components/EntryPicker';
import { Badge, Button, Card, Checkbox, Empty, ErrorNote, Field, Input, Modal, Spinner, Stat, Textarea, cx, useAction, useLoad } from '../components/ui';
import { addDays, clock, hm, money, niceDate } from '../format';
import { ExpensesPanel } from './Expenses';
import { CalendarPanel } from '../components/CalendarPanel';

interface Summary { today: string; today_minutes: number; week_minutes: number; month_minutes: number; month_pay_cents: number }

export default function Track() {
  const [tab, setTab] = useState<'time' | 'expenses'>('time');
  return (
    <div className="space-y-5">
      <div className="flex gap-1 border-b border-stone-200">
        {(['time', 'expenses'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={cx('-mb-px border-b-2 px-4 py-2 text-sm font-medium capitalize', tab === t ? 'border-brand-700 text-brand-800' : 'border-transparent text-stone-500 hover:text-stone-800')}>
            {t}
          </button>
        ))}
      </div>
      {tab === 'time' ? <TimePanel /> : <ExpensesPanel />}
    </div>
  );
}

function TimePanel() {
  const { me } = useApp();
  const [refresh, setRefresh] = useState(0);
  const bump = useCallback(() => setRefresh((n) => n + 1), []);
  const [summary] = useLoad(() => api.get<Summary>('/time/summary'), [refresh]);
  const from = addDays(me.today, -30);
  const [list, listError, , loading] = useLoad(() => api.get<{ entries: Entry[] }>(`/time${qs({ from, to: me.today })}`), [refresh]);

  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat help="Time you've logged today, timer included." label="Today" value={summary ? hm(summary.today_minutes) : '–'} />
        <Stat label="This week" value={summary ? hm(summary.week_minutes) : '–'} />
        <Stat label="This month" value={summary ? hm(summary.month_minutes) : '–'} />
        <Stat help="What you'll be paid for this month's time so far: your exact minutes times your rate. Expenses aren't included." label="My pay this month" value={summary ? money(summary.month_pay_cents) : '–'} sub="Exact minutes × your rate" />
      </div>
      {me.calendar_enabled || me.user.role === 'admin' ? (
        <div className="grid gap-5 lg:grid-cols-3">
          <div className="lg:col-span-2"><EntryForm onSaved={bump} /></div>
          <CalendarPanel refresh={refresh} onLogged={bump} />
        </div>
      ) : (
        <EntryForm onSaved={bump} />
      )}
      <Card title="My time (last 30 days)" help="Click an entry to change it. Entries lock once they're older than the entry window, the month is closed, or the bill has gone in.">
        <ErrorNote error={listError} />
        {loading && !list ? <Spinner /> : <EntryList entries={list?.entries ?? []} onChanged={bump} />}
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ entry form

function EntryForm({ onSaved }: { onSaved: () => void }) {
  const { me } = useApp();
  const [mode, setMode] = useState<'timer' | 'manual'>(() => (localStorage.getItem('tk.mode') as 'timer' | 'manual') || 'timer');
  const [pick, setPick] = useState<Pick>(emptyPick);
  const [notes, setNotes] = useState('');
  const [date, setDate] = useState(me.today);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [duration, setDuration] = useState('');
  const [timer, setTimer] = useState<Timer | null>(null);
  const [offset, setOffset] = useState(0); // server clock minus browser clock, in ms
  const [now, setNow] = useState(Date.now());
  const { busy, run } = useAction();
  const [combos] = useLoad(() => api.get<Combo[]>('/time/recent-combos'), [timer?.started_at]);

  useEffect(() => localStorage.setItem('tk.mode', mode), [mode]);

  // The timer lives on the server, so poll to pick up starts/stops from other tabs or devices.
  const loadTimer = useCallback(async () => {
    const res = await api.get<{ timer: Timer | null; server_now: string }>('/timer');
    setOffset(Date.parse(res.server_now) - Date.now());
    setTimer(res.timer);
    if (res.timer) {
      setPick({ client_id: res.timer.client_id, engagement_id: res.timer.engagement_id, work_type_id: res.timer.work_type_id, task_id: res.timer.task_id });
      setNotes(res.timer.notes);
    }
  }, []);
  useEffect(() => {
    loadTimer().catch(() => {});
    const poll = setInterval(() => loadTimer().catch(() => {}), 30_000);
    const onFocus = () => loadTimer().catch(() => {});
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(poll); window.removeEventListener('focus', onFocus); };
  }, [loadTimer]);
  useEffect(() => {
    if (!timer) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [timer]);

  const elapsed = timer ? Math.max(0, (now + offset - Date.parse(timer.started_at)) / 1000) : 0;
  const longRun = timer && elapsed > me.settings.long_timer_hours * 3600;

  const reset = () => { setNotes(''); setStart(''); setEnd(''); setDuration(''); };

  const startTimer = () =>
    run(async () => {
      const res = await api.post<{ timer: Timer; saved_entry: unknown }>('/timer/start', { ...pick, notes });
      setTimer(res.timer);
      if (res.saved_entry) onSaved();
    }, 'Timer started');

  const stopTimer = () =>
    run(async () => {
      const res = await api.post<{ entry: Entry | null }>('/timer/stop', { notes });
      setTimer(null);
      reset();
      onSaved();
      return res;
    }).then((res) => res && !res.entry && alert('Under a minute, so nothing was saved.'));

  const discardTimer = () => {
    if (!confirm('Discard the running timer without saving any time?')) return;
    run(async () => { await api.del('/timer'); setTimer(null); }, 'Timer discarded');
  };

  const saveTimerChanges = (patch: Record<string, unknown>) => run(async () => setTimer((await api.patch<{ timer: Timer }>('/timer', patch)).timer));

  const saveManual = () =>
    run(async () => {
      const body: Record<string, unknown> = { ...pick, work_date: date, notes };
      if (start || end) Object.assign(body, { start_time: start, end_time: end });
      else body.hours = duration;
      await api.post('/time', body);
      reset();
      onSaved();
    }, 'Time saved');

  const ready = pickComplete(pick);
  const usingCombo = (c: Combo) => pick.task_id === c.task_id && pick.engagement_id === c.engagement_id;

  return (
    <Card
      title={timer ? 'Timer running' : 'Log time'}
      help="Timer: pick the client and task, then Start, and Stop when you're done. Manual: enter a date and either start and end times or hours."
      actions={
        !timer && (
          <div className="inline-flex rounded-md border border-stone-300 p-0.5 text-sm">
            {(['timer', 'manual'] as const).map((m) => (
              <button key={m} onClick={() => setMode(m)} className={cx('rounded px-3 py-1 capitalize', mode === m ? 'bg-brand-700 text-white' : 'text-stone-600 hover:bg-stone-100')}>
                {m === 'timer' ? 'Timer' : 'Manual'}
              </button>
            ))}
          </div>
        )
      }
    >
      <div className="space-y-4">
        {!timer && combos && combos.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-stone-500">Recent</span>
            {combos.map((c) => (
              <button
                key={`${c.engagement_id}-${c.task_id}`}
                onClick={() => setPick({ client_id: c.client_id, engagement_id: c.engagement_id, work_type_id: c.work_type_id, task_id: c.task_id })}
                className={cx('rounded-full border px-3 py-1 text-xs', usingCombo(c) ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-stone-300 text-stone-700 hover:bg-stone-50')}
              >
                {c.client_name} · {c.task_name}
              </button>
            ))}
          </div>
        )}

        <EntryPicker
          value={pick}
          onChange={(p) => {
            setPick(p);
            if (timer && pickComplete(p) && (p.task_id !== timer.task_id || p.engagement_id !== timer.engagement_id)) {
              saveTimerChanges({ engagement_id: p.engagement_id, work_type_id: p.work_type_id, task_id: p.task_id });
            }
          }}
        />

        <Field label="Notes" help="Write a short line the client will understand, e.g. Redlined Aetna amendment sections 4 to 7." hint="Notes appear on the client's invoice, so write them for the client to read.">
          <Textarea
            rows={3}
            value={notes}
            placeholder="What did you accomplish? e.g. Redlined Aetna amendment sections 4–7"
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => timer && notes !== timer.notes && saveTimerChanges({ notes })}
          />
        </Field>

        {timer ? (
          <div className="flex flex-wrap items-center gap-4">
            <div className={cx('tabular rounded-md px-4 py-2 font-mono text-3xl', longRun ? 'bg-amber-50 text-amber-800' : 'bg-brand-50 text-brand-800')}>{clock(elapsed)}</div>
            <Button variant="primary" size="lg" busy={busy} onClick={stopTimer}>Stop and save</Button>
            <Button variant="ghost" onClick={discardTimer}>Discard</Button>
            {longRun && <span className="text-sm text-amber-800">This timer has run over {me.settings.long_timer_hours} hours. Forgot to stop it?</span>}
          </div>
        ) : mode === 'timer' ? (
          <Button variant="primary" size="lg" disabled={!ready} busy={busy} onClick={startTimer}>▶ Start timer</Button>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Date">
              <Input type="date" value={date} max={me.today} min={me.user.role === 'admin' ? undefined : addDays(me.today, -me.settings.entry_window_days)} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Start">
              <Input type="time" value={start} onChange={(e) => { setStart(e.target.value); setDuration(''); }} />
            </Field>
            <Field label="End">
              <Input type="time" value={end} onChange={(e) => { setEnd(e.target.value); setDuration(''); }} />
            </Field>
            <span className="pb-2 text-sm text-stone-500">or</span>
            <Field label="Hours">
              <Input className="w-28" placeholder="1.5 or 1:30" value={duration} onChange={(e) => { setDuration(e.target.value); setStart(''); setEnd(''); }} />
            </Field>
            <Button variant="primary" size="lg" disabled={!ready || (!duration && !(start && end))} busy={busy} onClick={saveManual}>Save entry</Button>
          </div>
        )}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ list

export function EntryList({ entries, onChanged, showPerson }: { entries: Entry[]; onChanged: () => void; showPerson?: boolean }) {
  const [editing, setEditing] = useState<Entry | null>(null);
  const { run } = useAction();
  const byDate = useMemo(() => {
    const m = new Map<string, Entry[]>();
    for (const e of entries) m.set(e.work_date, [...(m.get(e.work_date) ?? []), e]);
    return [...m.entries()];
  }, [entries]);

  if (!entries.length) return <Empty>No time logged in this range yet.</Empty>;

  const remove = (e: Entry) => {
    if (!confirm(`Delete ${hm(e.minutes)} on ${niceDate(e.work_date)}?`)) return;
    run(async () => { await api.del(`/time/${e.id}`); onChanged(); }, 'Entry deleted');
  };

  return (
    <div className="space-y-5">
      {byDate.map(([date, rows]) => (
        <div key={date}>
          <div className="mb-1 flex items-baseline justify-between border-b border-stone-200 pb-1">
            <h3 className="text-sm font-semibold text-stone-700">{niceDate(date)}</h3>
            <span className="tabular text-sm text-stone-500">{hm(rows.reduce((s, r) => s + r.minutes, 0))}</span>
          </div>
          <ul className="divide-y divide-stone-100">
            {rows.map((e) => (
              <li key={e.id} className="flex flex-wrap items-start gap-x-4 gap-y-1 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm">
                    {showPerson && <span className="font-medium">{e.user_name} · </span>}
                    <span className="font-medium">{e.client_name}</span>
                    <span className="text-stone-500"> / {e.engagement_name} / {e.work_type_name} / </span>
                    <span>{e.task_name}</span>
                  </div>
                  {e.notes ? <p className="mt-0.5 whitespace-pre-line text-sm text-stone-600">{e.notes}</p> : <p className="mt-0.5 text-sm italic text-amber-700">No notes</p>}
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {e.start_time && <Badge>{e.start_time}–{e.end_time}</Badge>}
                    {e.from_timer ? <Badge tone="teal">Timer</Badge> : null}
                    {!e.billable && <Badge>Non-billable</Badge>}
                    {e.is_late ? <Badge tone="amber">Entered late</Badge> : null}
                    {e.long_timer ? <Badge tone="amber">Long timer</Badge> : null}
                    {e.status === 'billed' && <Badge tone="blue">Billed</Badge>}
                    {e.source === 'minutedock' && <Badge>MinuteDock</Badge>}
                  </div>
                </div>
                <div className="tabular w-16 text-right text-sm font-medium">{hm(e.minutes)}</div>
                <div className="flex w-32 justify-end gap-1">
                  {e.editable ? (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(e)}>Edit</Button>
                      <Button size="sm" variant="ghost" onClick={() => remove(e)}>Delete</Button>
                    </>
                  ) : (
                    <span className="pt-1 text-xs text-stone-400" title="Outside the entry window, in a closed month, or already billed">Locked</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {editing && <EditEntryModal entry={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />}
    </div>
  );
}

export function EditEntryModal({ entry, onClose, onSaved }: { entry: Entry; onClose: () => void; onSaved: () => void }) {
  const { me, isAdmin } = useApp();
  const [pick, setPick] = useState<Pick>({ client_id: entry.client_id, engagement_id: entry.engagement_id, work_type_id: entry.work_type_id, task_id: entry.task_id });
  const [date, setDate] = useState(entry.work_date);
  const [start, setStart] = useState(entry.start_time ?? '');
  const [end, setEnd] = useState(entry.end_time ?? '');
  const [duration, setDuration] = useState(entry.start_time ? '' : (entry.minutes / 60).toFixed(2));
  const [notes, setNotes] = useState(entry.notes);
  const [billable, setBillable] = useState(!!entry.billable);
  const { busy, run } = useAction();

  const save = () =>
    run(async () => {
      const body: Record<string, unknown> = { ...pick, work_date: date, notes, ...(isAdmin ? { billable } : {}) };
      if (start || end) Object.assign(body, { start_time: start, end_time: end });
      else body.hours = duration;
      await api.patch(`/time/${entry.id}`, body);
      onSaved();
    }, 'Entry updated');

  return (
    <Modal open title="Edit entry" onClose={onClose} wide>
      <div className="space-y-4">
        <EntryPicker value={pick} onChange={setPick} />
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Date"><Input type="date" value={date} max={isAdmin ? undefined : me.today} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label="Start"><Input type="time" value={start} onChange={(e) => { setStart(e.target.value); setDuration(''); }} /></Field>
          <Field label="End"><Input type="time" value={end} onChange={(e) => { setEnd(e.target.value); setDuration(''); }} /></Field>
          <span className="pb-2 text-sm text-stone-500">or</span>
          <Field label="Hours"><Input className="w-28" value={duration} onChange={(e) => { setDuration(e.target.value); setStart(''); setEnd(''); }} /></Field>
          {isAdmin && <div className="pb-2"><Checkbox label="Billable" checked={billable} onChange={setBillable} /></div>}
        </div>
        <Field label="Notes"><Textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!pickComplete(pick)} onClick={save}>Save changes</Button>
        </div>
      </div>
    </Modal>
  );
}
