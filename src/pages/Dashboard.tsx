/** Admin dashboard: engagement burn against ceilings/budgets, and the team's entry habits. */
import { useState } from 'react';
import { api } from '../api';
import { useApp } from '../state';
import { Badge, Button, Card, Empty, ErrorNote, Spinner, Table, cx, useLoad } from '../components/ui';
import { hm, money, monthLabel, niceDate, shiftMonth } from '../format';

interface EngStat {
  engagement_id: number; engagement_name: string; client_name: string; billing_model: 'hourly' | 'fixed_fee';
  hours: number; cost_cents: number; owner_cost_cents: number; billed_cents: number; missing_pay_rate_minutes: number;
  monthly_fee_cents: number | null; target_margin_pct: number | null; ceiling_cents: number | null;
  shadow_rate_cents: number | null; shadow_hours_available: number | null; budget_hours: number | null; budget_cents: number | null;
  pct_of_limit: number | null; projected_cents: number | null; projected_pct: number | null; margin_cents: number; margin_pct: number | null;
}

function Meter({ pct, projected, thresholds }: { pct: number; projected: number | null; thresholds: number[] }) {
  const tone = pct >= 100 ? 'bg-red-600' : pct >= (thresholds[0] ?? 75) ? 'bg-amber-500' : 'bg-brand-600';
  return (
    <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-stone-100" title={`${pct}% used${projected !== null ? `, ${projected}% projected` : ''}`}>
      {projected !== null && projected > pct && <div className="absolute inset-y-0 left-0 bg-stone-300" style={{ width: `${Math.min(projected, 100)}%` }} />}
      <div className={cx('absolute inset-y-0 left-0', tone)} style={{ width: `${Math.min(pct, 100)}%` }} />
    </div>
  );
}

export default function Dashboard() {
  const { me } = useApp();
  const [month, setMonth] = useState(me.today.slice(0, 7));
  const [data, error, , loading] = useLoad(() => api.get<{ thresholds: number[]; engagements: EngStat[] }>(`/dashboard?month=${month}`), [month]);
  const fixed = data?.engagements.filter((e) => e.billing_model === 'fixed_fee') ?? [];
  const hourly = data?.engagements.filter((e) => e.billing_model === 'hourly') ?? [];
  const all = data?.engagements ?? [];
  const revenue = all.reduce((t, e) => t + e.billed_cents, 0);
  const ownerCost = all.reduce((t, e) => t + (e.owner_cost_cents ?? 0), 0);
  const contractorCost = all.reduce((t, e) => t + e.cost_cents, 0) - ownerCost;
  const gross = revenue - contractorCost;
  const pct = (n: number) => (revenue ? ` (${Math.round((n / revenue) * 1000) / 10}%)` : '');

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">{monthLabel(month)}</h1>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, -1))}>‹ Prev</Button>
          <Button size="sm" disabled={month >= me.today.slice(0, 7)} onClick={() => setMonth(shiftMonth(month, 1))}>Next ›</Button>
        </div>
      </div>
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : data && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ['Expected revenue', money(revenue), 'Hourly work at bill rates (after rounding) plus this month\'s fixed fees.'],
              ['Contractor cost', money(contractorCost), 'What the team is owed for this month\'s time, at their pay rates.'],
              ['Gross margin', money(gross) + pct(gross), 'Expected revenue minus contractor cost.'],
              ['After your own time', money(gross - ownerCost) + pct(gross - ownerCost), `Gross margin less your own hours at your rate (${money(ownerCost)}).`],
            ].map(([label, value, help]) => (
              <div key={label} className="rounded-lg border border-stone-200 bg-white p-4" title={help}>
                <div className="text-xs font-medium uppercase tracking-wide text-stone-500">{label}</div>
                <div className={cx('tabular mt-1 text-xl font-semibold', value.startsWith('-') && 'text-red-700')}>{value}</div>
                <div className="mt-1 text-xs text-stone-500">{help}</div>
              </div>
            ))}
          </div>
          <Card title="Fixed-fee engagements" actions={<span className="text-xs text-stone-500">Bar: cost vs. ceiling. Grey: projected month end.</span>}>
            {!fixed.length ? <Empty>No fixed-fee engagements.</Empty> : (
              <div className="divide-y divide-stone-100">
                {fixed.map((e) => (
                  <div key={e.engagement_id} className="grid gap-3 py-3 md:grid-cols-[1.4fr_2fr_1fr]">
                    <div>
                      <div className="font-medium">{e.client_name} / {e.engagement_name}</div>
                      <div className="text-xs text-stone-500">Fee {money(e.monthly_fee_cents)} · target margin {e.target_margin_pct ?? 0}% · ceiling {money(e.ceiling_cents)}</div>
                    </div>
                    <div className="space-y-1">
                      <Meter pct={e.pct_of_limit ?? 0} projected={e.projected_pct} thresholds={data.thresholds} />
                      <div className="flex justify-between text-xs text-stone-600">
                        <span>{money(e.cost_cents)} cost · {e.pct_of_limit ?? 0}%</span>
                        <span>Projected {money(e.projected_cents)} ({e.projected_pct ?? 0}%)</span>
                      </div>
                    </div>
                    <div className="text-right text-sm">
                      <div className="tabular font-medium">{e.hours.toFixed(2)} h{e.shadow_hours_available ? <span className="text-stone-500"> of ~{e.shadow_hours_available}</span> : null}</div>
                      <div className={cx('tabular text-xs', e.margin_cents < 0 ? 'text-red-700' : 'text-stone-500')}>Margin {money(e.margin_cents)}{e.margin_pct !== null ? ` (${e.margin_pct}%)` : ''}</div>
                      {e.missing_pay_rate_minutes > 0 && <Badge tone="amber">{hm(e.missing_pay_rate_minutes)} without pay rate</Badge>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Hourly engagements">
            {!hourly.length ? <Empty>No hourly time this month.</Empty> : (
              <Table>
                <thead><tr><th>Client / engagement</th><th className="text-right!">Hours</th><th className="text-right!">Billed</th><th className="text-right!">Cost</th><th className="text-right!">Margin</th><th className="w-48">Budget</th></tr></thead>
                <tbody>
                  {hourly.map((e) => (
                    <tr key={e.engagement_id}>
                      <td>{e.client_name} / {e.engagement_name} {e.missing_pay_rate_minutes > 0 && <Badge tone="amber">Missing pay rate</Badge>}</td>
                      <td className="tabular text-right">{e.hours.toFixed(2)}</td>
                      <td className="tabular text-right">{money(e.billed_cents)}</td>
                      <td className="tabular text-right">{money(e.cost_cents)}</td>
                      <td className={cx('tabular text-right', e.margin_cents < 0 && 'text-red-700')}>{money(e.margin_cents)}{e.margin_pct !== null && <span className="text-stone-500"> ({e.margin_pct}%)</span>}</td>
                      <td>{e.pct_of_limit !== null ? <><Meter pct={e.pct_of_limit} projected={e.projected_pct} thresholds={data.thresholds} /><div className="mt-0.5 text-xs text-stone-500">{e.pct_of_limit}% of {e.budget_cents ? money(e.budget_cents) : `${e.budget_hours} h`}</div></> : <span className="text-xs text-stone-400">No budget</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

interface TeamPerson { id: number; name: string; email: string; role: string; reminders_enabled: number; last_entry_date: string | null; last_saved_at: string | null; week_minutes: number; month_minutes: number; late_this_month: number; entries_this_month: number; timer_started_at: string | null }

export function Team() {
  const [data, error, , loading] = useLoad(() => api.get<{ today: string; late_after_days: number; people: TeamPerson[] }>('/team'), []);
  const daysAgo = (date: string | null, today: string) => (date ? Math.round((Date.parse(today) - Date.parse(date)) / 86400000) : null);
  return (
    <Card title="Team" actions={data && <span className="text-xs text-stone-500">An entry is late when it's saved more than {data.late_after_days} days after the work date.</span>}>
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : data && (
        <Table>
          <thead><tr><th>Person</th><th>Last entry</th><th className="text-right!">This week</th><th className="text-right!">This month</th><th className="text-right!">Late this month</th><th>Status</th></tr></thead>
          <tbody>
            {data.people.map((p) => {
              const ago = daysAgo(p.last_entry_date, data.today);
              const latePct = p.entries_this_month ? Math.round((p.late_this_month / p.entries_this_month) * 100) : 0;
              return (
                <tr key={p.id}>
                  <td><div className="font-medium">{p.name}</div><div className="text-xs text-stone-500">{p.email}</div></td>
                  <td className={cx(ago !== null && ago > 2 && 'text-amber-700')}>{p.last_entry_date ? `${niceDate(p.last_entry_date)} (${ago === 0 ? 'today' : `${ago}d ago`})` : 'Never'}</td>
                  <td className="tabular text-right">{hm(p.week_minutes)}</td>
                  <td className="tabular text-right">{hm(p.month_minutes)}</td>
                  <td className={cx('tabular text-right', p.late_this_month > 0 && 'font-medium text-amber-700')}>{p.late_this_month}{p.late_this_month > 0 && ` (${latePct}%)`}</td>
                  <td className="space-x-1">
                    {p.timer_started_at && <Badge tone="teal">Timer running</Badge>}
                    {!p.reminders_enabled && <Badge>Reminders off</Badge>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
