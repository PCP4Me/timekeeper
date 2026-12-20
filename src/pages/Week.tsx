/**
 * Weekly timesheet: one row per client / engagement / task, one column per day.
 * Typing hours into an empty cell creates an entry; a cell with one entry edits it; a cell
 * with several entries opens them. Days outside the entry window or in a closed month are read-only.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, qs } from '../api';
import { useApp } from '../state';
import type { Combo, DayStatus, Entry } from '../types';
import { EntryPicker, emptyPick, pickComplete, type Pick } from '../components/EntryPicker';
import { Badge, Button, Card, ErrorNote, Field, Help, Input, Modal, Spinner, Textarea, cx, useAction, useLoad } from '../components/ui';
import { addDays, decHours, hm, mondayOf, niceDate, parseHours } from '../format';
import { EditEntryModal } from './Track';

interface Row {
  key: string;
  engagement_id: number;
  work_type_id: number;
  task_id: number;
  client_name: string;
  engagement_name: string;
  work_type_name: string;
  task_name: string;
}

const rowKey = (e: { engagement_id: number; work_type_id: number; task_id: number }) => `${e.engagement_id}-${e.work_type_id}-${e.task_id}`;
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export default function Week() {
  const { me, catalog } = useApp();
  const [start, setStart] = useState(() => mondayOf(me.today));
  const end = addDays(start, 6);
  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(start, i)), [start]);
  const [refresh, setRefresh] = useState(0);
  const bump = () => setRefresh((n) => n + 1);
  const [data, error, , loading] = useLoad(
    () => Promise.all([
      api.get<{ entries: Entry[] }>(`/time${qs({ from: start, to: end, limit: 2000 })}`),
      api.get<{ days: DayStatus[] }>(`/time/days${qs({ from: start, to: end })}`),
    ]),
    [start, refresh],
  );
  const [extraRows, setExtraRows] = useState<Row[]>([]);
  const [adding, setAdding] = useState(false);
  const [openCell, setOpenCell] = useState<{ row: Row; date: string } | null>(null);
  useEffect(() => setExtraRows([]), [start]);

  const entries = useMemo(() => (data?.[0].entries ?? []).filter((e) => e.user_id === me.user.id), [data, me.user.id]);
  const days = useMemo(() => new Map((data?.[1].days ?? []).map((d) => [d.date, d])), [data]);

  const rows = useMemo(() => {
    const m = new Map<string, Row>();
    for (const e of entries) {
      const key = rowKey(e);
      if (!m.has(key)) m.set(key, { key, engagement_id: e.engagement_id, work_type_id: e.work_type_id, task_id: e.task_id, client_name: e.client_name, engagement_name: e.engagement_name, work_type_name: e.work_type_name, task_name: e.task_name });
    }
    for (const r of extraRows) if (!m.has(r.key)) m.set(r.key, r);
    return [...m.values()].sort((a, b) => a.client_name.localeCompare(b.client_name) || a.engagement_name.localeCompare(b.engagement_name) || a.task_name.localeCompare(b.task_name));
  }, [entries, extraRows]);

  const cellEntries = (row: Row, date: string) => entries.filter((e) => e.work_date === date && rowKey(e) === row.key);
  const dayTotal = (date: string) => entries.filter((e) => e.work_date === date).reduce((s, e) => s + e.minutes, 0);
  const rowTotal = (row: Row) => entries.filter((e) => rowKey(e) === row.key).reduce((s, e) => s + e.minutes, 0);
  const weekTotal = entries.reduce((s, e) => s + e.minutes, 0);

  const addRow = (p: Pick) => {
    const eng = catalog.engagements.find((e) => e.id === p.engagement_id);
    const client = catalog.clients.find((c) => c.id === eng?.client_id);
    const wt = catalog.work_types.find((w) => w.id === p.work_type_id);
    const task = catalog.tasks.find((t) => t.id === p.task_id);
    if (!eng || !client || !wt || !task) return;
    const row: Row = { key: rowKey({ engagement_id: eng.id, work_type_id: wt.id, task_id: task.id }), engagement_id: eng.id, work_type_id: wt.id, task_id: task.id, client_name: client.name, engagement_name: eng.name, work_type_name: wt.name, task_name: task.name };
    setExtraRows((rs) => (rs.some((r) => r.key === row.key) ? rs : [...rs, row]));
    setAdding(false);
  };

  const thisWeek = mondayOf(me.today);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-2 text-lg font-semibold">Week of {niceDate(start)}<Help text="One row per client and task. Type hours into a day's box (1.5 or 1:30) and they save on their own. Use Add a row for a new client or task. A lock means the day can no longer be changed; hover it to see why. An amber dot means an entry has no notes yet." /></h1>
        <Button size="sm" aria-label="Previous week" onClick={() => setStart(addDays(start, -7))}>‹ Prev</Button>
        <Button size="sm" disabled={start === thisWeek} onClick={() => setStart(thisWeek)}>This week</Button>
        <Button size="sm" aria-label="Next week" disabled={start >= thisWeek} onClick={() => setStart(addDays(start, 7))}>Next ›</Button>
        <span className="ml-auto text-sm text-stone-600">Week total <span className="tabular font-semibold text-stone-900">{hm(weekTotal)}</span></span>
      </div>
      <ErrorNote error={error} />
      <Card>
        {loading && !data ? <Spinner /> : (
          <div className="-m-4 overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b border-stone-200 text-xs uppercase tracking-wide text-stone-500">
                  <th className="px-4 py-2 text-left font-medium">Client / engagement / task</th>
                  {dates.map((d, i) => {
                    const st = days.get(d);
                    return (
                      <th key={d} className={cx('w-20 px-1 py-2 text-center font-medium', i >= 5 && 'bg-stone-50', d === me.today && 'text-brand-800')} title={st?.reason ?? undefined}>
                        <div>{DOW[i]}{st && !st.writable && <span aria-label="Locked"> 🔒</span>}</div>
                        <div className="font-normal normal-case">{Number(d.slice(8))}</div>
                      </th>
                    );
                  })}
                  <th className="w-20 px-3 py-2 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={9} className="px-4 py-8 text-center text-stone-500">No time this week yet. Add a row to start filling it in.</td></tr>
                )}
                {rows.map((row) => (
                  <tr key={row.key} className="border-b border-stone-100">
                    <td className="max-w-xs px-4 py-1.5">
                      <div className="truncate font-medium" title={`${row.client_name} / ${row.engagement_name}`}>{row.client_name} <span className="font-normal text-stone-500">/ {row.engagement_name}</span></div>
                      <div className="truncate text-xs text-stone-500">{row.work_type_name} / {row.task_name}</div>
                    </td>
                    {dates.map((d, i) => (
                      <td key={d} className={cx('px-1 py-1', i >= 5 && 'bg-stone-50')}>
                        <Cell row={row} date={d} entries={cellEntries(row, d)} day={days.get(d)} onChanged={bump} onOpen={() => setOpenCell({ row, date: d })} />
                      </td>
                    ))}
                    <td className="tabular px-3 text-right font-medium">{decHours(rowTotal(row)) || '–'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="text-stone-700">
                  <td className="px-4 py-2">
                    <Button size="sm" onClick={() => setAdding(true)}>+ Add row</Button>
                  </td>
                  {dates.map((d, i) => (
                    <td key={d} className={cx('tabular px-1 py-2 text-center font-semibold', i >= 5 && 'bg-stone-50')}>{decHours(dayTotal(d)) || '–'}</td>
                  ))}
                  <td className="tabular px-3 text-right font-semibold">{decHours(weekTotal) || '–'}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Card>
      <p className="text-xs text-stone-500">
        Type hours as 1.5 or 1:30, then press Enter or Tab. Clear a cell to delete its entry. Click ⋯ in a cell to add notes or split it into several entries.
        Notes appear on the client's invoice.
      </p>
      {adding && <AddRowModal onClose={() => setAdding(false)} onAdd={addRow} />}
      {openCell && (
        <CellModal
          row={openCell.row}
          date={openCell.date}
          entries={cellEntries(openCell.row, openCell.date)}
          day={days.get(openCell.date)}
          onClose={() => setOpenCell(null)}
          onChanged={bump}
        />
      )}
    </div>
  );
}

function Cell({ row, date, entries, day, onChanged, onOpen }: { row: Row; date: string; entries: Entry[]; day?: DayStatus; onChanged: () => void; onOpen: () => void }) {
  const total = entries.reduce((s, e) => s + e.minutes, 0);
  const writable = !!day?.writable;
  const editable = writable && (entries.length === 0 || (entries.length === 1 && entries[0].editable));
  const [val, setVal] = useState(decHours(total));
  const { busy, run } = useAction();
  const saving = useRef(false);
  useEffect(() => setVal(decHours(total)), [total]);
  const missingNotes = entries.some((e) => !e.notes.trim());

  const commit = async () => {
    if (saving.current) return;
    const m = parseHours(val);
    const reset = () => setVal(decHours(total));
    if (m !== null && Number.isNaN(m)) {
      reset();
      await run(async () => { throw new Error('Type hours like 1.5 or 1:30'); });
      return;
    }
    if ((m ?? 0) === total) { reset(); return; }
    saving.current = true;
    try {
      if (entries.length === 0) {
        const ok = await run(async () => {
          await api.post('/time', { work_date: date, engagement_id: row.engagement_id, work_type_id: row.work_type_id, task_id: row.task_id, minutes: m, notes: '' });
          return true;
        });
        if (ok) onChanged(); else reset();
      } else if (!m) {
        if (!confirm(`Delete ${hm(total)} on ${niceDate(date)}?`)) { reset(); return; }
        const ok = await run(async () => { await api.del(`/time/${entries[0].id}`); return true; }, 'Entry deleted');
        if (ok) onChanged(); else reset();
      } else {
        const ok = await run(async () => { await api.patch(`/time/${entries[0].id}`, { minutes: m }); return true; });
        if (ok) onChanged(); else reset();
      }
    } finally {
      saving.current = false;
    }
  };

  if (!editable) {
    return (
      <button
        type="button"
        onClick={entries.length || writable ? onOpen : undefined}
        disabled={!entries.length && !writable}
        title={!writable ? day?.reason ?? 'Locked' : 'Several entries: click to see them'}
        className={cx('tabular relative h-9 w-full rounded-md text-center', entries.length ? 'text-stone-800 hover:bg-stone-100' : 'cursor-default text-stone-300', !writable && 'bg-stone-100/60')}
      >
        {decHours(total) || '·'}
        {entries.length > 1 && <span className="absolute right-1 top-0.5 text-[10px] text-stone-400">×{entries.length}</span>}
        {missingNotes && <span className="absolute bottom-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500" title="An entry here has no notes" />}
      </button>
    );
  }
  return (
    <div className="group relative">
      <input
        aria-label={`${row.task_name} on ${date}`}
        inputMode="decimal"
        className={cx('tabular h-9 w-full rounded-md border px-1 text-center focus:border-brand-600 focus:outline-none', busy ? 'border-brand-300 bg-brand-50' : 'border-stone-200 hover:border-stone-300')}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') { setVal(decHours(total)); (e.target as HTMLInputElement).blur(); }
        }}
      />
      {missingNotes && <span className="pointer-events-none absolute bottom-1 left-1 h-1.5 w-1.5 rounded-full bg-amber-500" title="No notes yet" />}
      <button
        type="button"
        tabIndex={-1}
        onClick={onOpen}
        title="Notes and entries"
        className={cx('absolute right-0.5 top-0.5 rounded px-1 text-xs leading-none text-stone-400 hover:bg-stone-200 hover:text-stone-700', entries.length ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}
      >
        ⋯
      </button>
    </div>
  );
}

function CellModal({ row, date, entries, day, onClose, onChanged }: { row: Row; date: string; entries: Entry[]; day?: DayStatus; onClose: () => void; onChanged: () => void }) {
  const [editing, setEditing] = useState<Entry | null>(null);
  const [hours, setHours] = useState('');
  const [notes, setNotes] = useState('');
  const { busy, run } = useAction();

  const add = () =>
    run(async () => {
      await api.post('/time', { work_date: date, engagement_id: row.engagement_id, work_type_id: row.work_type_id, task_id: row.task_id, hours, notes });
      setHours('');
      setNotes('');
      onChanged();
    }, 'Entry added');

  return (
    <Modal open title={`${row.client_name} · ${row.task_name} · ${niceDate(date)}`} onClose={onClose} wide>
      <div className="space-y-4">
        <p className="text-sm text-stone-500">{row.engagement_name} / {row.work_type_name}</p>
        {entries.length === 0 && <p className="text-sm text-stone-500">No entries in this cell yet.</p>}
        <ul className="divide-y divide-stone-100">
          {entries.map((e) => <NotesRow key={e.id} entry={e} onChanged={onChanged} onEdit={() => setEditing(e)} />)}
        </ul>
        {day?.writable ? (
          <div className="rounded-md border border-stone-200 p-3">
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-stone-500">Add an entry</div>
            <div className="flex flex-wrap items-start gap-3">
              <Field label="Hours"><Input className="w-24" placeholder="1.5" value={hours} onChange={(e) => setHours(e.target.value)} /></Field>
              <Field label="Notes" className="min-w-64 flex-1"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What did you accomplish?" /></Field>
            </div>
            <div className="mt-2 flex justify-end"><Button variant="primary" busy={busy} disabled={!hours} onClick={add}>Add entry</Button></div>
          </div>
        ) : (
          <p className="text-sm text-stone-500">{day?.reason ?? 'This day is locked.'}</p>
        )}
        <div className="flex justify-end"><Button onClick={onClose}>Done</Button></div>
      </div>
      {editing && <EditEntryModal entry={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />}
    </Modal>
  );
}

function NotesRow({ entry, onChanged, onEdit }: { entry: Entry; onChanged: () => void; onEdit: () => void }) {
  const [notes, setNotes] = useState(entry.notes);
  const { busy, run } = useAction();
  useEffect(() => setNotes(entry.notes), [entry.notes]);
  const save = () => notes !== entry.notes && run(async () => { await api.patch(`/time/${entry.id}`, { notes }); onChanged(); }, 'Notes saved');
  const remove = () => {
    if (!confirm(`Delete ${hm(entry.minutes)}?`)) return;
    run(async () => { await api.del(`/time/${entry.id}`); onChanged(); }, 'Entry deleted');
  };
  return (
    <li className="flex flex-wrap items-start gap-3 py-2">
      <div className="tabular w-16 pt-2 text-sm font-medium">{hm(entry.minutes)}</div>
      <div className="min-w-64 flex-1">
        {entry.editable ? (
          <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={save} placeholder="Add notes for the invoice" disabled={busy} />
        ) : (
          <p className="whitespace-pre-line pt-2 text-sm text-stone-700">{entry.notes || <span className="italic text-stone-400">No notes</span>}</p>
        )}
        <div className="mt-1 flex gap-1.5">
          {entry.start_time && <Badge>{entry.start_time}–{entry.end_time}</Badge>}
          {entry.from_timer ? <Badge tone="teal">Timer</Badge> : null}
          {entry.status === 'billed' && <Badge tone="blue">Billed</Badge>}
        </div>
      </div>
      {entry.editable && (
        <div className="flex gap-1 pt-1">
          <Button size="sm" variant="ghost" onClick={onEdit}>Edit</Button>
          <Button size="sm" variant="ghost" onClick={remove}>Delete</Button>
        </div>
      )}
    </li>
  );
}

function AddRowModal({ onClose, onAdd }: { onClose: () => void; onAdd: (p: Pick) => void }) {
  const [pick, setPick] = useState<Pick>(emptyPick);
  const [combos] = useLoad(() => api.get<Combo[]>('/time/recent-combos'), []);
  return (
    <Modal open title="Add a row" onClose={onClose} wide>
      <div className="space-y-4">
        {combos && combos.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-stone-500">Recent</span>
            {combos.map((c) => (
              <button
                key={`${c.engagement_id}-${c.task_id}`}
                onClick={() => onAdd({ client_id: c.client_id, engagement_id: c.engagement_id, work_type_id: c.work_type_id, task_id: c.task_id })}
                className="rounded-full border border-stone-300 px-3 py-1 text-xs text-stone-700 hover:bg-stone-50"
              >
                {c.client_name} · {c.task_name}
              </button>
            ))}
          </div>
        )}
        <EntryPicker value={pick} onChange={setPick} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!pickComplete(pick)} onClick={() => onAdd(pick)}>Add row</Button>
        </div>
      </div>
    </Modal>
  );
}
