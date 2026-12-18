/** Time report for everyone; margin, estimating and contractor reports for admins. */
import { useMemo, useState } from 'react';
import { api, qs } from '../api';
import { useApp } from '../state';
import type { Entry, User } from '../types';
import { EditEntryModal } from './Track';
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, Select, Spinner, Stat, Table, cx, useLoad } from '../components/ui';
import { hrs, money, monthBounds, monthLabel, shiftMonth } from '../format';

type Tab = 'time' | 'margin' | 'estimate' | 'contractors';

export default function Reports() {
  const { isAdmin } = useApp();
  const [tab, setTab] = useState<Tab>('time');
  const tabs: [Tab, string][] = isAdmin
    ? [['time', 'Time'], ['margin', 'Margin'], ['estimate', 'Estimating'], ['contractors', 'Contractors']]
    : [['time', 'Time']];
  return (
    <div className="space-y-5">
      {tabs.length > 1 && (
        <div className="flex gap-1 border-b border-stone-200">
          {tabs.map(([t, label]) => (
            <button key={t} onClick={() => setTab(t)} className={cx('-mb-px border-b-2 px-4 py-2 text-sm font-medium', tab === t ? 'border-brand-700 text-brand-800' : 'border-transparent text-stone-500 hover:text-stone-800')}>
              {label}
            </button>
          ))}
        </div>
      )}
      {tab === 'time' && <TimeReport />}
      {tab === 'margin' && <MarginReport />}
      {tab === 'estimate' && <EstimateReport />}
      {tab === 'contractors' && <ContractorReport />}
    </div>
  );
}

// ------------------------------------------------------------------ shared filters

interface Filters {
  from: string;
  to: string;
  user_id: string;
  client_id: string;
  engagement_id: string;
  work_type_id: string;
  task_id: string;
}

function useFilters(): [Filters, (f: Partial<Filters>) => void] {
  const { me } = useApp();
  const month = me.today.slice(0, 7);
  const [f, setF] = useState<Filters>({ ...monthBounds(month), user_id: '', client_id: '', engagement_id: '', work_type_id: '', task_id: '' });
  return [f, (p) => setF((cur) => ({ ...cur, ...p }))];
}

function FilterBar({ f, set, people = true }: { f: Filters; set: (p: Partial<Filters>) => void; people?: boolean }) {
  const { me, catalog, isAdmin } = useApp();
  const [users] = useLoad(() => (isAdmin ? api.get<User[]>('/users') : Promise.resolve([] as User[])), [isAdmin]);
  const month = me.today.slice(0, 7);
  const presets: [string, { from: string; to: string }][] = [
    ['This month', monthBounds(month)],
    ['Last month', monthBounds(shiftMonth(month, -1))],
    ['Last 90 days', { from: new Date(Date.parse(me.today) - 89 * 86400000).toISOString().slice(0, 10), to: me.today }],
    ['This year', { from: `${me.today.slice(0, 4)}-01-01`, to: me.today }],
    ['All time', { from: '2000-01-01', to: me.today }],
  ];
  const engagements = catalog.engagements.filter((e) => !f.client_id || e.client_id === Number(f.client_id));
  const tasks = catalog.tasks.filter((t) => !f.work_type_id || t.work_type_id === Number(f.work_type_id));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {presets.map(([label, r]) => (
          <button key={label} onClick={() => set(r)} className={cx('rounded-full border px-3 py-1 text-xs', f.from === r.from && f.to === r.to ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-stone-300 text-stone-600 hover:bg-stone-50')}>
            {label}
          </button>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-7">
        <Field label="From"><Input type="date" value={f.from} onChange={(e) => set({ from: e.target.value })} /></Field>
        <Field label="To"><Input type="date" value={f.to} onChange={(e) => set({ to: e.target.value })} /></Field>
        {isAdmin && people && (
          <Field label="Person">
            <Select value={f.user_id} onChange={(e) => set({ user_id: e.target.value })}>
              <option value="">Everyone</option>
              {users?.map((u) => <option key={u.id} value={u.id}>{u.name}{u.active ? '' : ' (inactive)'}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Client">
          <Select value={f.client_id} onChange={(e) => set({ client_id: e.target.value, engagement_id: '' })}>
            <option value="">All clients</option>
            {catalog.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Engagement">
          <Select value={f.engagement_id} onChange={(e) => set({ engagement_id: e.target.value })}>
            <option value="">All</option>
            {engagements.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </Field>
        <Field label="Work type">
          <Select value={f.work_type_id} onChange={(e) => set({ work_type_id: e.target.value, task_id: '' })}>
            <option value="">All</option>
            {catalog.work_types.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </Select>
        </Field>
        <Field label="Task">
          <Select value={f.task_id} onChange={(e) => set({ task_id: e.target.value })}>
            <option value="">All</option>
            {tasks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
        </Field>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ time report

interface TimeRow { id: number; user_id: number; work_date: string; worker: string; client: string; engagement: string; billing_model?: string; work_type: string; task: string; minutes: number; billed_minutes?: number; amount_cents?: number; cost_cents: number; notes: string; status: string; source: string }
interface Group { key: string; label: string; minutes: number; billed_minutes?: number; amount_cents?: number; fee_cents?: number; cost_cents: number; payable_cents?: number; net_cents?: number; entries: number }
interface Money { hourly_cents: number; fee_cents: number; fees_included: boolean; billable_cents: number; payable_cents: number; net_cents: number; net_pct: number | null; missing_pay_hours: number }

function TimeReport() {
  const { isAdmin } = useApp();
  const [f, set] = useFilters();
  const [groupBy, setGroupBy] = useState('client');
  const query = qs({ ...f, group_by: groupBy });
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [data, error, , loading] = useLoad(
    () => api.get<{ totals: { minutes: number; billed_minutes?: number; amount_cents?: number; cost_cents: number }; money?: Money; groups: Group[]; rows: TimeRow[]; truncated: boolean }>(`/reports/time${query}`),
    [query, refresh],
  );
  // Admins can fix an entry straight from the report (e.g. imported time with the wrong client).
  const openEntry = async (r: TimeRow) => {
    const res = await api.get<{ entries: Entry[] }>(`/time${qs({ from: r.work_date, to: r.work_date, user_id: String(r.user_id) })}`);
    const entry = res.entries.find((e) => e.id === r.id);
    if (entry) setEditing(entry);
  };
  const exportQs = qs({ ...f });

  return (
    <>
      <Card
        title="Filters"
        actions={
          <>
            <a href={`/api/export/time.csv${exportQs}`}><Button size="sm" variant="primary">Download CSV</Button></a>
            {isAdmin && <a href={`/api/export/time.json${exportQs}`} target="_blank" rel="noreferrer"><Button size="sm">JSON</Button></a>}
          </>
        }
      >
        <FilterBar f={f} set={set} />
      </Card>
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : data && (
        <>
          {isAdmin && data.money ? (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Hours" value={hrs(data.totals.minutes)} sub={`${hrs(data.totals.billed_minutes ?? 0)} billed after rounding`} />
              <Stat
                label="Billable"
                value={money(data.money.billable_cents)}
                sub={data.money.fees_included
                  ? `${money(data.money.hourly_cents)} hourly + ${money(data.money.fee_cents)} retainers`
                  : 'Hourly only: retainers show without a person, work type or task filter'}
              />
              <Stat
                label="Payable"
                value={money(data.money.payable_cents)}
                sub={data.money.missing_pay_hours ? `${data.money.missing_pay_hours} hours have no pay rate yet` : 'Contractor pay, exact minutes'}
              />
              <Stat
                label="Net expected"
                value={money(data.money.net_cents)}
                sub={data.money.net_pct !== null ? `${data.money.net_pct}% of billable` : undefined}
              />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Hours" value={hrs(data.totals.minutes)} />
              <Stat label="My pay" value={money(data.totals.cost_cents)} />
            </div>
          )}
          <Card
            title="Summary"
            actions={
              <Select className="w-44" value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                {[['client', 'By client'], ['engagement', 'By engagement'], ['worker', 'By person'], ['work_type', 'By work type'], ['task', 'By task'], ['month', 'By month'], ['date', 'By day']].map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </Select>
            }
          >
            {!data.groups.length ? <Empty>No time matches these filters.</Empty> : (
              <Table>
                <thead><tr><th>Group</th><th className="text-right!">Entries</th><th className="text-right!">Hours</th>{isAdmin ? <><th className="text-right!">Billed hrs</th><th className="text-right!">Billable</th><th className="text-right!">Payable</th><th className="text-right!">Net</th></> : <th className="text-right!">Pay</th>}</tr></thead>
                <tbody>
                  {data.groups.map((g) => (
                    <tr key={g.key}>
                      <td>{g.label}</td>
                      <td className="tabular text-right">{g.entries}</td>
                      <td className="tabular text-right">{hrs(g.minutes)}</td>
                      {isAdmin ? (
                        <>
                          <td className="tabular text-right">{hrs(g.billed_minutes ?? 0)}</td>
                          <td className="tabular text-right" title={g.fee_cents ? `${money(g.amount_cents ?? 0)} hourly + ${money(g.fee_cents)} retainer` : undefined}>{money((g.amount_cents ?? 0) + (g.fee_cents ?? 0))}</td>
                          <td className="tabular text-right">{money(g.payable_cents ?? 0)}</td>
                          <td className={cx('tabular text-right font-medium', (g.net_cents ?? 0) < 0 && 'text-red-700')}>{money(g.net_cents ?? 0)}</td>
                        </>
                      ) : <td className="tabular text-right">{money(g.cost_cents)}</td>}
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
          <Card title={`Entries${data.truncated ? ' (first 2,000, download CSV for all)' : ''}`}>
            {!data.rows.length ? <Empty>No entries.</Empty> : (
              <Table>
                <thead><tr><th>Date</th><th>Person</th><th>Client / engagement</th><th>Work type / task</th><th>Notes</th><th className="text-right!">Hours</th>{isAdmin ? <><th className="text-right!">Bill</th><th className="text-right!">Pay</th><th /></> : <th className="text-right!">Pay</th>}</tr></thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r.id}>
                      <td className="whitespace-nowrap">{r.work_date}</td>
                      <td className="whitespace-nowrap">{r.worker}</td>
                      <td>{r.client} / {r.engagement}</td>
                      <td>{r.work_type} / {r.task}</td>
                      <td className="max-w-md text-stone-600">{r.notes}{r.source === 'minutedock' && <> <Badge>MinuteDock</Badge></>}</td>
                      <td className="tabular text-right">{hrs(r.minutes)}</td>
                      {isAdmin && (
                        <td className="tabular whitespace-nowrap text-right">
                          {r.billing_model === 'fixed_fee' ? <span className="text-xs text-stone-500">Retainer</span> : money(r.amount_cents ?? 0)}
                        </td>
                      )}
                      <td className="tabular text-right">{money(r.cost_cents ?? 0)}</td>
                      {isAdmin && <td className="text-right">{r.status === 'open' && <Button size="sm" variant="ghost" onClick={() => void openEntry(r)}>Edit</Button>}</td>}
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
      {editing && <EditEntryModal entry={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setRefresh((n) => n + 1); }} />}
    </>
  );
}

// ------------------------------------------------------------------ margin

interface MarginRow { month: string; engagement_id: number; client: string; engagement: string; billing_model: string; hours: number; billed_cents: number; cost_cents: number; margin_cents: number; margin_pct: number | null; missing_pay_rate: boolean }

function MarginReport() {
  const [f, set] = useFilters();
  const query = qs({ from: f.from, to: f.to, client_id: f.client_id, engagement_id: f.engagement_id });
  const [data, error, , loading] = useLoad(() => api.get<{ rows: MarginRow[] }>(`/reports/margin${query}`), [query]);
  const totals = useMemo(() => (data?.rows ?? []).reduce((t, r) => ({ billed: t.billed + r.billed_cents, cost: t.cost + r.cost_cents }), { billed: 0, cost: 0 }), [data]);
  return (
    <>
      <Card title="Filters"><FilterBar f={f} set={set} people={false} /></Card>
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : data && (
        <>
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Billed" value={money(totals.billed)} />
            <Stat label="Contractor cost" value={money(totals.cost)} />
            <Stat label="Margin" value={money(totals.billed - totals.cost)} sub={totals.billed ? `${(((totals.billed - totals.cost) / totals.billed) * 100).toFixed(1)}%` : undefined} />
          </div>
          <Card title="By engagement and month">
            {!data.rows.length ? <Empty>No time in this range.</Empty> : (
              <Table>
                <thead><tr><th>Month</th><th>Client / engagement</th><th>Model</th><th className="text-right!">Hours</th><th className="text-right!">Billed</th><th className="text-right!">Cost</th><th className="text-right!">Margin</th><th className="text-right!">%</th></tr></thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={`${r.month}-${r.engagement_id}`}>
                      <td>{r.month}</td>
                      <td>{r.client} / {r.engagement} {r.missing_pay_rate && <Badge tone="amber">Missing pay rate</Badge>}</td>
                      <td>{r.billing_model === 'fixed_fee' ? 'Fixed fee' : 'Hourly'}</td>
                      <td className="tabular text-right">{r.hours.toFixed(2)}</td>
                      <td className="tabular text-right">{money(r.billed_cents)}</td>
                      <td className="tabular text-right">{money(r.cost_cents)}</td>
                      <td className={cx('tabular text-right', r.margin_cents < 0 && 'text-red-700')}>{money(r.margin_cents)}</td>
                      <td className={cx('tabular text-right', (r.margin_pct ?? 0) < 0 && 'text-red-700')}>{r.margin_pct === null ? '' : `${r.margin_pct}%`}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ estimating

interface Stats { count: number; median: number; min: number; max: number; mean: number }
interface EstEng { engagement_id: number; client: string; engagement: string; first_month: string; last_month: string; months: number; total_hours: number; max_people: number; monthly: { month: string; hours: number }[] }

function EstimateReport() {
  const { catalog } = useApp();
  const [workTypeId, setWorkTypeId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [from, setFrom] = useState('');
  const query = qs({ work_type_id: taskId ? '' : workTypeId, task_id: taskId, from });
  const [data, error, , loading] = useLoad(
    () => (workTypeId || taskId ? api.get<{ engagements: EstEng[]; per_engagement_total: Stats | null; per_active_month: Stats | null }>(`/reports/estimate${query}`) : Promise.resolve(null)),
    [query],
  );
  const tasks = catalog.tasks.filter((t) => !workTypeId || t.work_type_id === Number(workTypeId));
  const statLine = (s: Stats | null) => (s ? `median ${s.median} h · range ${s.min}–${s.max} h · ${s.count} samples` : 'No data');
  return (
    <>
      <Card title="How long does this kind of work take?">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Work type">
            <Select value={workTypeId} onChange={(e) => { setWorkTypeId(e.target.value); setTaskId(''); }}>
              <option value="">Choose…</option>
              {catalog.work_types.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </Select>
          </Field>
          <Field label="Task (optional)">
            <Select value={taskId} onChange={(e) => setTaskId(e.target.value)}>
              <option value="">All tasks</option>
              {tasks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          </Field>
          <Field label="Only work since" hint="Leave blank to include all history, MinuteDock included">
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
        </div>
      </Card>
      <ErrorNote error={error} />
      {loading && (workTypeId || taskId) && !data ? <Spinner /> : data && (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <Stat label="Total hours per engagement" value={data.per_engagement_total ? `${data.per_engagement_total.median} h` : '–'} sub={statLine(data.per_engagement_total)} />
            <Stat label="Hours per active month" value={data.per_active_month ? `${data.per_active_month.median} h` : '–'} sub={statLine(data.per_active_month)} />
          </div>
          <Card title="Past engagements">
            {!data.engagements.length ? <Empty>No history for this selection.</Empty> : (
              <Table>
                <thead><tr><th>Client / engagement</th><th>Period</th><th className="text-right!">Months</th><th className="text-right!">People</th><th className="text-right!">Total hours</th><th>Monthly hours</th></tr></thead>
                <tbody>
                  {data.engagements.map((e) => (
                    <tr key={e.engagement_id}>
                      <td>{e.client} / {e.engagement}</td>
                      <td className="whitespace-nowrap">{e.first_month} to {e.last_month}</td>
                      <td className="tabular text-right">{e.months}</td>
                      <td className="tabular text-right">{e.max_people}</td>
                      <td className="tabular text-right font-medium">{e.total_hours.toFixed(2)}</td>
                      <td className="text-xs text-stone-600">{e.monthly.map((m) => `${m.month.slice(2)}: ${m.hours}`).join(' · ')}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ contractors

interface Person { user_id: number; worker: string; hours: number; pay_cents: number; expense_cents: number; late_entries: number; missing_pay_rate: boolean; lines: { client: string; engagement: string; hours: number; pay_rate_cents: number; pay_cents: number }[] }

function ContractorReport() {
  const { me } = useApp();
  const [month, setMonth] = useState(me.today.slice(0, 7));
  const [data, error, , loading] = useLoad(() => api.get<{ people: Person[] }>(`/reports/contractors?month=${month}`), [month]);
  return (
    <Card
      title={`Contractor summary, ${monthLabel(month)}`}
      actions={
        <>
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, -1))}>‹ Prev</Button>
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, 1))}>Next ›</Button>
        </>
      }
    >
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : !data?.people.length ? <Empty>No time this month.</Empty> : (
        <Table>
          <thead><tr><th>Person</th><th>Breakdown</th><th className="text-right!">Hours</th><th className="text-right!">Pay</th><th className="text-right!">Expenses</th><th className="text-right!">Late entries</th></tr></thead>
          <tbody>
            {data.people.map((p) => (
              <tr key={p.user_id} className="align-top">
                <td className="font-medium">{p.worker} {p.missing_pay_rate && <Badge tone="amber">Missing pay rate</Badge>}</td>
                <td className="text-xs text-stone-600">{p.lines.map((l, i) => <div key={i}>{l.client} / {l.engagement}: {l.hours} h × {money(l.pay_rate_cents)} = {money(l.pay_cents)}</div>)}</td>
                <td className="tabular text-right">{p.hours.toFixed(2)}</td>
                <td className="tabular text-right">{money(p.pay_cents)}</td>
                <td className="tabular text-right">{money(p.expense_cents)}</td>
                <td className={cx('tabular text-right', p.late_entries > 0 && 'text-amber-700')}>{p.late_entries}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
