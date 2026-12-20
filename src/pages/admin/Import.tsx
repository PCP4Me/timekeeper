/** Admin: bring MinuteDock history across, then map its tasks to work types. */
import { useMemo, useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, User } from '../../types';
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, Select, Spinner, Table, useAction, useLoad } from '../../components/ui';

/** RFC 4180 CSV parser (quoted fields, embedded commas, quotes and newlines). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

const TARGETS = [
  ['date', 'Date', ['date', 'entry date', 'logged at']],
  ['user', 'User', ['user', 'user name', 'staff', 'person']],
  ['client', 'Contact (client)', ['contact', 'contact name', 'client', 'customer']],
  ['project', 'Project (engagement)', ['project', 'project name']],
  ['task', 'Task', ['task', 'tasks', 'task name']],
  ['hours', 'Hours (decimal)', ['hours', 'duration (hours)', 'duration hours', 'billable hours']],
  ['minutes', 'Minutes', ['minutes', 'duration (minutes)', 'duration minutes', 'duration']],
  ['notes', 'Description / notes', ['description', 'notes', 'entry description']],
  ['rate', 'Billing rate', ['rate', 'hourly rate', 'billing rate', 'billable rate']],
  ['billable', 'Billable flag', ['billable', 'is billable']],
  ['external_id', 'Entry ID', ['id', 'entry id', 'time entry id']],
] as const;
type Target = (typeof TARGETS)[number][0];

function guess(headers: string[]): Record<Target, number> {
  const out = {} as Record<Target, number>;
  for (const [key, , names] of TARGETS) {
    const lower = headers.map((h) => h.trim().toLowerCase());
    out[key] = lower.findIndex((h) => (names as readonly string[]).includes(h));
    if (out[key] === -1) out[key] = lower.findIndex((h) => (names as readonly string[]).some((n) => h.startsWith(n)));
  }
  // A column that is clearly hours should not also be read as minutes.
  if (out.minutes !== -1 && out.minutes === out.hours) out.minutes = -1;
  return out;
}

export default function Import() {
  const [rows, setRows] = useState<string[][] | null>(null);
  const [fileName, setFileName] = useState('');
  const [map, setMap] = useState<Record<Target, number> | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; imported: number; duplicates: number; errors: { row: number; message: string }[] } | null>(null);
  const [mapRefresh, setMapRefresh] = useState(0);
  const { reloadCatalog } = useApp();
  const { busy, run } = useAction();

  const headers = rows?.[0] ?? [];
  const body = rows?.slice(1) ?? [];

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const parsed = parseCsv(await file.text());
    setFileName(file.name);
    setRows(parsed);
    setMap(guess(parsed[0] ?? []));
    setProgress(null);
  };

  const toRecord = (r: string[]) => {
    const rec: Record<string, string> = {};
    for (const [key] of TARGETS) if (map && map[key] >= 0) rec[key] = r[map[key]] ?? '';
    return rec;
  };

  const doImport = () =>
    run(async () => {
      const total = body.length;
      const state = { done: 0, total, imported: 0, duplicates: 0, errors: [] as { row: number; message: string }[] };
      setProgress({ ...state });
      for (let i = 0; i < total; i += 500) {
        const chunk = body.slice(i, i + 500).map(toRecord);
        const res = await api.post<{ imported: number; duplicates: number; errors: { row: number; message: string }[] }>('/import/minutedock', { rows: chunk });
        state.done = Math.min(i + 500, total);
        state.imported += res.imported;
        state.duplicates += res.duplicates;
        state.errors.push(...res.errors.map((e) => ({ row: e.row + i + 2, message: e.message })));
        setProgress({ ...state });
      }
      setMapRefresh((n) => n + 1);
      await reloadCatalog();
    }, 'Import finished');

  const ready = map && map.date >= 0 && map.user >= 0 && map.client >= 0 && (map.hours >= 0 || map.minutes >= 0);

  return (
    <div className="space-y-5">
      <MinuteDockApiImport onDone={() => setMapRefresh((n) => n + 1)} />
      <MinuteDockSettingsImport />
      <Card title="Or: 1. Export a CSV from MinuteDock">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-stone-700">
          <li>In MinuteDock open Reports, set the date range to cover all your history, and choose Download, then Time entries (CSV).</li>
          <li>Archived contacts and projects only export from the Archived view, so repeat for those.</li>
          <li>Upload each file below. Running a file twice is safe; repeated rows are skipped.</li>
        </ol>
      </Card>
      <Card title="Or: 2. Upload the CSV and match columns">
        <Input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} />
        {rows && map && (
          <div className="mt-4 space-y-4">
            <p className="text-sm text-stone-600">{fileName}: {body.length.toLocaleString()} rows. Check that each field points at the right column.</p>
            <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {TARGETS.map(([key, label]) => (
                <Field key={key} label={label}>
                  <Select value={map[key]} onChange={(e) => setMap({ ...map, [key]: Number(e.target.value) })}>
                    <option value={-1}>(not in file)</option>
                    {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
                  </Select>
                </Field>
              ))}
            </div>
            <Table>
              <thead><tr>{TARGETS.filter(([k]) => map[k] >= 0).map(([k, label]) => <th key={k}>{label}</th>)}</tr></thead>
              <tbody>
                {body.slice(0, 5).map((r, i) => (
                  <tr key={i}>{TARGETS.filter(([k]) => map[k] >= 0).map(([k]) => <td key={k} className="max-w-xs truncate">{r[map[k]]}</td>)}</tr>
                ))}
              </tbody>
            </Table>
            <Button variant="primary" disabled={!ready} busy={busy} onClick={doImport}>Import {body.length.toLocaleString()} entries</Button>
            {!ready && <p className="text-sm text-amber-700">Date, User, Contact and a duration column are required.</p>}
          </div>
        )}
        {progress && (
          <div className="mt-4 space-y-2 text-sm">
            <div className="h-2 overflow-hidden rounded bg-stone-100"><div className="h-full bg-brand-600" style={{ width: `${(progress.done / Math.max(progress.total, 1)) * 100}%` }} /></div>
            <p>{progress.done.toLocaleString()} of {progress.total.toLocaleString()} processed · {progress.imported.toLocaleString()} imported · {progress.duplicates.toLocaleString()} already there · {progress.errors.length} problems</p>
            {progress.errors.length > 0 && (
              <ul className="max-h-40 overflow-auto rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                {progress.errors.slice(0, 200).map((e, i) => <li key={i}>Row {e.row}: {e.message}</li>)}
              </ul>
            )}
          </div>
        )}
      </Card>
      <TaskMapping refresh={mapRefresh} />
      <HistoryPayRates />
    </div>
  );
}

function TaskMapping({ refresh }: { refresh: number }) {
  const { reloadCatalog } = useApp();
  const [tick, setTick] = useState(0);
  const [rows, error, , loading] = useLoad(() => api.get<{ md_task_name: string; work_type_id: number | null; work_type_name: string | null; entries: number }[]>('/import/task-map'), [refresh, tick]);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), [refresh, tick]);
  const { run } = useAction();
  const workTypes = (cat?.work_types ?? []).filter((w) => w.name !== 'Unmapped (MinuteDock)');
  const unmapped = rows?.filter((r) => !r.work_type_id).length ?? 0;
  return (
    <Card title={<>3. Assign each MinuteDock task to a work type {unmapped > 0 && <Badge tone="amber">{unmapped} to do</Badge>}</>}>
      <p className="mb-3 text-sm text-stone-600">MinuteDock has no work types, so each task needs one here once. The estimating report groups history by these.</p>
      <ErrorNote error={error} />
      {loading && !rows ? <Spinner /> : !rows?.length ? <Empty>Nothing imported yet.</Empty> : (
        <Table>
          <thead><tr><th>MinuteDock task</th><th className="text-right!">Entries</th><th>Work type</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.md_task_name}>
                <td>{r.md_task_name}</td>
                <td className="tabular text-right">{r.entries.toLocaleString()}</td>
                <td>
                  <Select className="max-w-xs py-1" value={r.work_type_id ?? ''} onChange={(e) => e.target.value && run(async () => {
                    await api.put('/import/task-map', { md_task_name: r.md_task_name, work_type_id: Number(e.target.value) });
                    setTick((n) => n + 1);
                    await reloadCatalog();
                  }, 'Mapped')}>
                    <option value="">Choose…</option>
                    {workTypes.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </Select>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function HistoryPayRates() {
  const { catalog } = useApp();
  const [users] = useLoad(() => api.get<User[]>('/users'), []);
  const [f, setF] = useState({ user_id: '', client_id: '', from: '', to: '', rate: '' });
  const [result, setResult] = useState<string | null>(null);
  const { busy, run } = useAction();
  const allClients = useMemo(() => catalog.clients, [catalog]);
  return (
    <Card title="4. Optional: past pay rates for margin history">
      <p className="mb-3 text-sm text-stone-600">MinuteDock has billing rates but not what each contractor was paid. Add past pay rates here to see historical margin. Hours-based estimating works without them.</p>
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Field label="Person"><Select value={f.user_id} onChange={(e) => setF({ ...f, user_id: e.target.value })}><option value="">Choose…</option>{users?.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</Select></Field>
        <Field label="Client"><Select value={f.client_id} onChange={(e) => setF({ ...f, client_id: e.target.value })}><option value="">Choose…</option>{allClients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
        <Field label="From"><Input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
        <Field label="To"><Input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <Field label="Rate ($/h)"><Input inputMode="decimal" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} /></Field>
        <div className="flex items-end">
          <Button variant="primary" disabled={!f.user_id || !f.client_id || !f.from || !f.to || !f.rate} busy={busy}
            onClick={() => run(async () => { const r = await api.post<{ updated: number }>('/import/pay-rate', f); setResult(`${r.updated} imported entries updated.`); })}>Apply</Button>
        </div>
      </div>
      {result && <p className="mt-2 text-sm text-stone-600">{result}</p>}
    </Card>
  );
}

interface MdLookups {
  created: { users: number; clients: number; engagements: number };
  users: { id: string; email: string; name: string }[];
  contacts: { id: string; name: string }[];
  projects: { id: string; name: string; contact_id: string | null }[];
  tasks: { id: string; name: string }[];
}
interface MdEntry {
  id: string; user_id: string; contact_id: string | null; project_id: string | null; task_ids: string[];
  notes: string; minutes: number; date: string; rate: string;
}

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** One-click import straight from the MinuteDock API with a personal access token. */
function MinuteDockApiImport({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState('');
  const [through, setThrough] = useState(todayLocal());
  const [status, setStatus] = useState<string[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const { reloadCatalog } = useApp();
  const { busy, run } = useAction();

  const go = () =>
    run(async () => {
      const log: string[] = [];
      const say = (line: string) => { log.push(line); setStatus([...log]); };
      const problems: string[] = [];
      setErrors([]);
      say('Reading people, clients, projects and tasks from MinuteDock...');
      const l = await api.post<MdLookups>('/import/minutedock-api/setup', { token });
      say(`Found ${l.users.length} people, ${l.contacts.length} clients, ${l.projects.length} projects and ${l.tasks.length} tasks. Added ${l.created.users} people, ${l.created.clients} clients and ${l.created.engagements} engagements.`);
      const user = new Map(l.users.map((u) => [u.id, u.email || u.name]));
      const contact = new Map(l.contacts.map((x) => [x.id, x.name]));
      const project = new Map(l.projects.map((p) => [p.id, p]));
      const task = new Map(l.tasks.map((x) => [x.id, x.name]));

      let imported = 0;
      let already = 0;
      let removed = 0;
      for (const person of l.users) {
        let offset = 0;
        let read = 0;
        const seen: string[] = [];
        const mark = log.length;
        for (;;) {
          say(`Reading ${person.name}'s time entries${offset ? ` ${(offset + 1).toLocaleString()} onward` : ''}...`);
          const page = await api.post<{ entries: MdEntry[]; received: number; done: boolean }>('/import/minutedock-api/entries', { token, offset, to: through, user_account: person.id });
          const rows = page.entries.map((e) => {
            const p = e.project_id ? project.get(e.project_id) : undefined;
            const contactId = e.contact_id ?? p?.contact_id ?? null;
            return {
              external_id: e.id,
              date: e.date,
              user: user.get(e.user_id) ?? person.email ?? person.name,
              client: (contactId && contact.get(contactId)) || '(No client in MinuteDock)',
              project: p?.name ?? '',
              task: e.task_ids.map((id) => task.get(id)).filter(Boolean).join(' + '),
              minutes: e.minutes,
              notes: e.notes,
              rate: e.rate,
            };
          });
          for (let i = 0; i < rows.length; i += 500) {
            const res = await api.post<{ imported: number; duplicates: number; errors: { row: number; message: string }[] }>('/import/minutedock', { rows: rows.slice(i, i + 500) });
            imported += res.imported;
            already += res.duplicates;
            problems.push(...res.errors.map((e) => { const r = rows[i + e.row]; return `${r.date} ${r.user} ${r.client}: ${e.message}`; }));
          }
          seen.push(...page.entries.map((e) => e.id));
          read += page.received;
          offset += page.received;
          if (page.done || page.received === 0) break;
        }
        // Entries deleted in MinuteDock since the last import go too (unbilled months only).
        const pr = await api.post<{ removed: number }>('/import/minutedock/prune', { user: person.email || person.name, to: through, ids: seen });
        removed += pr.removed;
        log.length = mark;
        say(`${person.name}: ${read.toLocaleString()} entries in MinuteDock${pr.removed ? `, ${pr.removed} deleted there and removed here` : ''}.`);
      }
      say(`Time entries: ${imported.toLocaleString()} added or updated, ${already.toLocaleString()} unchanged${removed ? `, ${removed} removed` : ''}${problems.length ? `, ${problems.length} skipped` : ''}.`);
      const rates = await api.post<{ added: number }>('/import/minutedock-api/rates', {});
      say(`Bill rates: added ${rates.added} (each person's latest rate per client). Rates you had already entered were left alone.`);
      say('Done. Next: assign MinuteDock tasks to work types below, then check People and Clients.');
      setErrors(problems);
      onDone();
      await reloadCatalog();
    }, 'MinuteDock import finished');

  return (
    <Card title="Import everything from MinuteDock (recommended)">
      <div className="space-y-3 text-sm text-stone-700">
        <p>
          Brings across people, clients, projects (as engagements), tasks, every time entry, and each person's bill rate per client.
          Running it again later adds new entries and brings across edits and deletions made in MinuteDock to time that hasn't been billed yet. Pay rates aren't in MinuteDock, so set those on People.
        </p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>In MinuteDock, open your profile, then Manage Access Tokens, and click Create Token.</li>
          <li>Paste the token here. Timekeeper uses it for this import only and doesn't save it.</li>
        </ol>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="MinuteDock access token">
            <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value.trim())} />
          </Field>
          <Field label="Import entries through">
            <Input type="date" value={through} onChange={(e) => setThrough(e.target.value)} />
          </Field>
        </div>
        <Button variant="primary" disabled={!token || !through} busy={busy} onClick={go}>Import from MinuteDock</Button>
        {busy && <Spinner />}
        {status.length > 0 && (
          <ul className="space-y-1 rounded border border-stone-200 bg-stone-50 p-3">
            {status.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
        )}
        {errors.length > 0 && (
          <ul className="max-h-40 overflow-auto rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
            {errors.slice(0, 200).map((e, i) => <li key={i}>{e}</li>)}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** Contacts, Projects and Tasks exports: settings the MinuteDock API doesn't expose. */
function MinuteDockSettingsImport() {
  const [result, setResult] = useState<{ counts: { clients: number; engagements: number; tasks: number; rates: number }; notes: string[] } | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const { reloadCatalog } = useApp();
  const { busy, run } = useAction();

  const onFiles = (list: FileList | null) =>
    run(async () => {
      if (!list?.length) return;
      const body: Record<'contacts' | 'projects' | 'tasks', Record<string, string>[]> = { contacts: [], projects: [], tasks: [] };
      const seen: string[] = [];
      for (const file of Array.from(list)) {
        const [head, ...rest] = parseCsv(await file.text());
        if (!head) continue;
        const kind = head.includes('Project Name') ? 'projects' : head.includes('Task Name') ? 'tasks' : head.includes('Contact Name') ? 'contacts' : null;
        if (!kind) throw new Error(`${file.name} doesn't look like a MinuteDock Contacts, Projects or Tasks export`);
        body[kind].push(...rest.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? '']))));
        seen.push(`${file.name} (${kind})`);
      }
      setFiles(seen);
      setResult(await api.post('/import/minutedock-settings', body));
      await reloadCatalog();
    }, 'MinuteDock settings applied');

  return (
    <Card title="Bring in MinuteDock client settings">
      <div className="space-y-3 text-sm text-stone-700">
        <p>
          MinuteDock's API leaves out QuickBooks customer IDs, billing emails and references, budgets, per-person rates and which clients,
          projects and tasks are non-billable. Its Contacts, Projects and Tasks exports have them. Run the import above first.
        </p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>In MinuteDock, export Contacts, Projects and Tasks as CSV (choose "all" where it asks).</li>
          <li>Select all three files here at once. MinuteDock's settings replace what's in Timekeeper; running it twice is safe.</li>
        </ol>
        <Input type="file" multiple accept=".csv,text/csv" onChange={(e) => onFiles(e.target.files)} />
        {busy && <Spinner />}
        {result && (
          <div className="space-y-2 rounded border border-stone-200 bg-stone-50 p-3">
            <p>{files.join(', ')}</p>
            <p>Updated {result.counts.clients} clients, {result.counts.engagements} engagements and {result.counts.tasks} tasks, and set {result.counts.rates} per-person bill rates.</p>
            {result.notes.length > 0 && <ul className="list-disc pl-5 text-amber-800">{result.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
          </div>
        )}
      </div>
    </Card>
  );
}
