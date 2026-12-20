/** My bill: a contractor's month of time and expenses, submitted as their bill to Marc and Erin. */
import { useState } from 'react';
import { api } from '../api';
import { useApp, useRoute } from '../state';
import { Badge, Button, Card, Empty, ErrorNote, Field, Spinner, Stat, Table, Textarea, useAction, useLoad } from '../components/ui';
import { money, monthLabel, niceDate, shiftMonth } from '../format';

export interface BillLine { date: string; client: string; engagement: string; work_type: string; task: string; notes: string; minutes: number; hours: number; pay_rate_cents: number; amount_cents: number }
export interface BillModel {
  user_id: number; name: string; bills_as: string; month: string;
  time: BillLine[]; expenses: { date: string; client: string; engagement: string; category: string; notes: string; amount_cents: number }[];
  summary: { client: string; engagement: string; pay_rate_cents: number; hours: number; amount_cents: number }[];
  hours: number; pay_cents: number; expense_cents: number; total_cents: number; missing_pay_rate: boolean;
}
export interface BillRecord { status: 'submitted' | 'approved' | 'returned'; submitted_at: string; reviewed_at: string | null; return_reason: string | null; note: string }
interface BillResponse { bill: BillModel; current: BillModel; record: BillRecord | null; changed: boolean }

export const BILL_STATUS: Record<BillRecord['status'], [string, 'blue' | 'green' | 'amber']> = {
  submitted: ['Submitted, waiting for review', 'blue'],
  approved: ['Approved', 'green'],
  returned: ['Sent back for a change', 'amber'],
};

export default function Bill() {
  const { me } = useApp();
  const { params } = useRoute();
  const userParam = params.get('user');
  const [month, setMonth] = useState(params.get('month') ?? shiftMonth(me.today.slice(0, 7), -1));
  const [refresh, setRefresh] = useState(0);
  const [data, error, , loading] = useLoad(
    () => api.get<BillResponse>(`/bills/${month}${userParam ? `?user=${userParam}` : ''}`),
    [month, userParam, refresh],
  );
  const [note, setNote] = useState('');
  const { busy, run } = useAction();
  const mine = !userParam || Number(userParam) === me.user.id;
  const rec = data?.record ?? null;
  const canSubmit = mine && data && (!rec || rec.status === 'returned') && (data.bill.time.length > 0 || data.bill.expenses.length > 0) && month <= me.today.slice(0, 7);

  const submit = (test = false) => {
    if (!data) return;
    const who = test ? 'Only you get the email' : 'Marc and Erin get it by email';
    if (!confirm(`${test ? 'Test: submit' : 'Submit'} your ${monthLabel(month)} bill for ${money(data.bill.total_cents)}? ${who}, and your ${monthLabel(month)} time locks until it's approved or sent back.`)) return;
    run(async () => { await api.post(`/bills/${month}/submit`, { note, test }); setNote(''); setRefresh((n) => n + 1); }, test ? 'Test bill submitted (emailed only you)' : 'Bill submitted');
  };

  const b = data?.bill;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-semibold">{mine ? 'My bill' : `${b?.name ?? ''}'s bill`}: {monthLabel(month)}</h1>
          {rec && <Badge tone={BILL_STATUS[rec.status][1]}>{BILL_STATUS[rec.status][0]}</Badge>}
        </div>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, -1))}>‹ Prev</Button>
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, 1))}>Next ›</Button>
        </div>
      </div>
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : b && (
        <>
          {rec?.status === 'returned' && (
            <div className="rounded border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              Sent back{rec.reviewed_at ? ` on ${niceDate(rec.reviewed_at.slice(0, 10))}` : ''}.{rec.return_reason ? ` Reason: ${rec.return_reason}` : ''} Your {monthLabel(month)} time is unlocked. Fix it, then submit again.
            </div>
          )}
          {rec && rec.status !== 'returned' && (
            <div className="rounded border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
              Submitted {niceDate(rec.submitted_at.slice(0, 10))}. This is the bill as it was sent. {mine ? `Your ${monthLabel(month)} time is locked; ask Marc or Erin to send the bill back if something needs to change.` : ''}
              {data.changed && <div className="mt-1 font-medium">Entries have changed since it was submitted: now {data.current.hours.toFixed(2)} h, {money(data.current.total_cents)}.</div>}
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-4">
            <Stat label="Bills as" value={<span className="text-base">{b.bills_as}</span>} />
            <Stat help="Your actual minutes, not rounded. You're paid on exactly what you log." label="Hours (exact)" value={b.hours.toFixed(2)} />
            <Stat label="Time" value={money(b.pay_cents)} sub={b.expense_cents ? `+ ${money(b.expense_cents)} expenses` : undefined} />
            <Stat help="Time plus reimbursable expenses. This is what Sevenya will pay you for the month." label="Total due" value={money(b.total_cents)} />
          </div>
          {b.missing_pay_rate && <ErrorNote error="Some entries have no pay rate yet, so they show $0. Marc or Erin can set it in People." />}

          {canSubmit && (
            <Card title="Submit this bill" help="Sends this bill to Marc and Erin and locks the month so the numbers can't change. If something's wrong they can send it back to you to fix.">
              <p className="mb-3 text-sm text-stone-600">Check the lines below. Submitting sends the bill to Marc and Erin and locks your {monthLabel(month)} entries. You're paid on your exact minutes.</p>
              <Field label="Note for Marc and Erin (optional)"><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
              <div className="mt-3 flex justify-end gap-2">{me.user.role === 'admin' && <Button busy={busy} onClick={() => submit(true)}>Test submit (email only me)</Button>}<Button variant="primary" busy={busy} onClick={() => submit()}>{rec?.status === 'returned' ? 'Submit bill again' : 'Submit bill'}</Button></div>
            </Card>
          )}

          <Card title="By client">
            {!b.summary.length ? <Empty>No time in {monthLabel(month)}.</Empty> : (
              <Table>
                <thead><tr><th>Client / engagement</th><th className="text-right!">Hours</th><th className="text-right!">Rate</th><th className="text-right!">Amount</th></tr></thead>
                <tbody>
                  {b.summary.map((g, i) => (
                    <tr key={i}><td>{g.client} / {g.engagement}</td><td className="tabular text-right">{g.hours.toFixed(2)}</td><td className="tabular text-right">{money(g.pay_rate_cents)}</td><td className="tabular text-right">{money(g.amount_cents)}</td></tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>

          {b.expenses.length > 0 && (
            <Card title="Expenses">
              <Table>
                <thead><tr><th>Date</th><th>Client / engagement</th><th>What</th><th className="text-right!">Amount</th></tr></thead>
                <tbody>{b.expenses.map((x, i) => <tr key={i}><td>{niceDate(x.date)}</td><td>{x.client} / {x.engagement}</td><td>{x.category}{x.notes ? `: ${x.notes}` : ''}</td><td className="tabular text-right">{money(x.amount_cents)}</td></tr>)}</tbody>
              </Table>
            </Card>
          )}

          {b.time.length > 0 && (
            <Card title={`Every entry (${b.time.length})`}>
              <Table>
                <thead><tr><th>Date</th><th>Client / engagement</th><th>Work</th><th className="text-right!">Hours</th><th className="text-right!">Rate</th><th className="text-right!">Amount</th></tr></thead>
                <tbody>
                  {b.time.map((l, i) => (
                    <tr key={i} className="align-top">
                      <td className="whitespace-nowrap">{niceDate(l.date)}</td>
                      <td>{l.client} / {l.engagement}</td>
                      <td>{l.work_type} / {l.task}{l.notes && <div className="text-xs text-stone-500">{l.notes}</div>}</td>
                      <td className="tabular text-right">{l.hours.toFixed(2)}</td>
                      <td className="tabular text-right">{money(l.pay_rate_cents)}</td>
                      <td className="tabular text-right">{money(l.amount_cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
