/** Month-end: close, review each client's draft invoice, push to QuickBooks, check contractor invoices. */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApp, useRoute } from '../state';
import { Badge, Button, Card, Empty, ErrorNote, Help, Input, Modal, Spinner, Table, Textarea, cx, useAction, useLoad } from '../components/ui';
import { money, monthLabel, shiftMonth } from '../format';
import { BILL_STATUS } from './Bill';

interface ClientRow {
  key: string; client_id: number; client_name: string; engagement_id: number | null; engagements: string[];
  hours: number; billed_hours: number; expense_cents: number; total_cents: number; warnings: string[]; entry_warnings: number;
  qbo_customer_id: string | null; pushed: { qbo_invoice_id: string | null; qbo_doc_number: string | null; pushed_at: string } | null;
}
interface Summary { month: string; closed: boolean; qbo_connected: boolean; minutedock_invoiced: { entries: number; hours: number; hourly_cents: number } | null; clients: ClientRow[]; over_ceiling: { client: string; engagement: string; pct: number }[] }

export default function MonthEnd() {
  const { me } = useApp();
  const { params } = useRoute();
  const [month, setMonth] = useState(params.get('month') ?? shiftMonth(me.today.slice(0, 7), -1));
  const [tab, setTab] = useState<'clients' | 'contractors'>(params.get('tab') === 'contractors' ? 'contractors' : 'clients');
  const [refresh, setRefresh] = useState(0);
  const [data, error, , loading] = useLoad(() => api.get<Summary>(`/monthend/${month}`), [month, refresh]);
  const [preview, setPreview] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [reopenOpen, setReopenOpen] = useState(false);
  const [results, setResults] = useState<{ key: string; status: string; message?: string; doc_number?: string | null }[] | null>(null);
  const { busy, run } = useAction();
  const reload = () => setRefresh((n) => n + 1);

  const close = () => {
    if (!confirm(`Close ${monthLabel(month)}? Nobody can change its time or expenses until an admin reopens it.`)) return;
    run(async () => { await api.post(`/periods/${month}/close`); reload(); }, `${monthLabel(month)} closed`);
  };

  const push = (keys: string[]) => {
    const n = keys.length || data?.clients.filter((c) => !c.pushed).length || 0;
    if (!confirm(`Create ${n} draft invoice${n === 1 ? '' : 's'} in QuickBooks? Entries on them will be marked billed and locked.`)) return;
    run(async () => {
      const res = await api.post<{ results: { key: string; status: string; message?: string; doc_number?: string | null }[] }>(`/monthend/${month}/push`, { keys });
      setResults(res.results);
      setSelected(new Set());
      reload();
    });
  };

  const toggle = (key: string) => setSelected((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const nameOf = (key: string) => data?.clients.find((c) => c.key === key)?.client_name ?? key;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold">Month end: {monthLabel(month)}<Help text="Client invoices: check each client's lines, fix anything odd, then push the invoices to QuickBooks. They arrive unsent, numbered after the last QuickBooks invoice, with receipts attached. Contractor invoices: approve or send back each person's submitted bill. Close month locks everyone's time for the month." /></h1>
          {data && (data.closed ? <Badge tone="blue">Closed</Badge> : <Badge tone="green">Open</Badge>)}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, -1))}>‹ Prev</Button>
          <Button size="sm" onClick={() => setMonth(shiftMonth(month, 1))}>Next ›</Button>
          {data && !data.closed && <Button size="sm" variant="primary" busy={busy} onClick={close}>Close month</Button>}
          {data?.closed && <Button size="sm" variant="danger" onClick={() => setReopenOpen(true)}>Reopen month</Button>}
        </div>
      </div>

      <div className="flex gap-1 border-b border-stone-200">
        {(['clients', 'contractors'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={cx('-mb-px border-b-2 px-4 py-2 text-sm font-medium', tab === t ? 'border-brand-700 text-brand-800' : 'border-transparent text-stone-500 hover:text-stone-800')}>
            {t === 'clients' ? 'Client invoices' : 'Contractor invoices'}
          </button>
        ))}
      </div>

      <ErrorNote error={error} />
      {tab === 'contractors' ? <ContractorCheck month={month} /> : loading && !data ? <Spinner /> : data && (
        <>
          {data.minutedock_invoiced && (
            <div className="mb-4 rounded border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
              MinuteDock already invoiced this month: {data.minutedock_invoiced.entries} entries, {data.minutedock_invoiced.hours} hours, {money(data.minutedock_invoiced.hourly_cents)} hourly.
              Those entries aren't on the drafts below. Retainer fees listed here were most likely invoiced in MinuteDock too, so don't push them again. See Reports for the full month.
            </div>
          )}
          {data.over_ceiling.length > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              Over ceiling or budget: {data.over_ceiling.map((o) => `${o.client} / ${o.engagement} (${o.pct}%)`).join(', ')}
            </div>
          )}
          {!data.qbo_connected && (
            <div className="rounded-md border border-stone-200 bg-white px-4 py-3 text-sm">QuickBooks isn't connected yet. <a className="text-brand-700 underline" href="#/admin/settings">Connect it in Settings</a> to push invoices. You can still review and export CSV.</div>
          )}
          {results && (
            <Card title="Push results" actions={<Button size="sm" variant="ghost" onClick={() => setResults(null)}>Dismiss</Button>}>
              <ul className="space-y-1 text-sm">
                {results.map((r) => (
                  <li key={r.key}>
                    <Badge tone={r.status === 'pushed' ? 'green' : r.status === 'error' ? 'red' : 'stone'}>{r.status}</Badge>{' '}
                    {nameOf(r.key)}{r.doc_number ? `: invoice #${r.doc_number}` : ''}{r.message ? `: ${r.message}` : ''}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card
            title="Clients to bill"
            actions={
              <>
                <a href={`/api/export/time.csv?from=${month}-01&to=${month}-31&billable_only=1`}><Button size="sm">CSV</Button></a>
                <Button size="sm" disabled={!data.closed || !data.qbo_connected || !selected.size} busy={busy} onClick={() => push([...selected])}>Push selected</Button>
                <Button size="sm" variant="primary" disabled={!data.closed || !data.qbo_connected} busy={busy} onClick={() => push([])}>Push all to QuickBooks</Button>
              </>
            }
          >
            {!data.closed && <p className="mb-3 text-sm text-stone-600">Close the month before pushing, so nothing changes after it's billed.</p>}
            {!data.clients.length ? <Empty>Nothing to bill this month.</Empty> : (
              <Table>
                <thead><tr><th /><th>Client</th><th className="text-right!">Hours</th><th className="text-right!">Billed hrs</th><th className="text-right!">Expenses</th><th className="text-right!">Total</th><th>Status</th><th /></tr></thead>
                <tbody>
                  {data.clients.map((c) => (
                    <tr key={c.key}>
                      <td>{!c.pushed && <input type="checkbox" className="accent-brand-700" checked={selected.has(c.key)} onChange={() => toggle(c.key)} aria-label={`Select ${c.client_name}`} />}</td>
                      <td>
                        <div className="font-medium">{c.client_name}</div>
                        <div className="text-xs text-stone-500">{c.engagements.join(' · ')}</div>
                      </td>
                      <td className="tabular text-right">{c.hours.toFixed(2)}</td>
                      <td className="tabular text-right">{c.billed_hours.toFixed(2)}</td>
                      <td className="tabular text-right">{money(c.expense_cents)}</td>
                      <td className="tabular text-right font-medium">{money(c.total_cents)}</td>
                      <td className="space-y-1">
                        {c.pushed ? <Badge tone="green">In QuickBooks #{c.pushed.qbo_doc_number ?? c.pushed.qbo_invoice_id}</Badge> : <Badge>Draft</Badge>}
                        {c.warnings.map((w) => <div key={w}><Badge tone="amber">{w}</Badge></div>)}
                      </td>
                      <td><Button size="sm" onClick={() => setPreview(c.key)}>Preview</Button></td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
      {preview && <InvoicePreview month={month} invoiceKey={preview} closed={!!data?.closed} onClose={() => { setPreview(null); reload(); }} />}
      <ReopenModal open={reopenOpen} month={month} onClose={() => setReopenOpen(false)} onDone={() => { setReopenOpen(false); reload(); }} />
    </div>
  );
}

function ReopenModal({ open, month, onClose, onDone }: { open: boolean; month: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const { busy, run } = useAction();
  return (
    <Modal open={open} title={`Reopen ${monthLabel(month)}`} onClose={onClose}>
      <p className="mb-3 text-sm text-stone-600">Reopening lets people change this month's time again (inside their entry window or with an unlock). The reason goes to the audit log.</p>
      <Textarea rows={3} value={reason} placeholder="Why are you reopening it?" onChange={(e) => setReason(e.target.value)} />
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={!reason.trim()} busy={busy} onClick={() => run(async () => { await api.post(`/periods/${month}/reopen`, { reason }); onDone(); }, 'Month reopened')}>Reopen</Button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ invoice preview

interface Line { entry_id: number; date: string; person: string; work_type: string; task: string; notes: string; minutes: number; billed_minutes: number; hours: number; billed_hours: number; rate_cents: number; amount_cents: number; billable: boolean; written_down: boolean; warnings: string[] }
interface QboLine { description: string; item: string; qty: number; rate: number; amount: number; service_date: string | null }
interface Section { engagement_id: number; engagement_name: string; po_code: string | null; billing_model: string; monthly_fee_cents: number | null; fee_month: string | null; fee_description: string | null; rounding_minutes: number; lines: Line[]; expenses: { expense_id: number; date: string; person: string; category: string; notes: string; amount_cents: number }[]; hours_total: number; billed_hours_total: number; time_amount_cents: number; expense_amount_cents: number; total_cents: number }
interface Invoice {
  key: string; client_name: string; qbo_customer_name: string | null; month: string; sections: Section[]; total_cents: number; pushed: unknown;
  memo: string; qbo_lines: QboLine[]; qbo_problems: string[]; qbo_txn_date: string;
}

function InvoicePreview({ month, invoiceKey, closed, onClose }: { month: string; invoiceKey: string; closed: boolean; onClose: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const [inv, error] = useLoad(() => api.get<Invoice>(`/monthend/${month}/invoice/${invoiceKey}`), [refresh]);
  const { run } = useAction();
  const locked = !!inv?.pushed;

  const adjust = (l: Line, body: Record<string, unknown>, success: string) => {
    const reason = prompt('Reason for this change (saved to the audit log):', '');
    if (reason === null) return;
    run(async () => { await api.patch(`/time/${l.entry_id}`, { ...body, reason }); setRefresh((n) => n + 1); }, success);
  };

  return (
    <Modal open wide title={inv ? `${inv.client_name}: ${monthLabel(month)}` : 'Invoice preview'} onClose={onClose}>
      <ErrorNote error={error} />
      {!inv ? <Spinner /> : (
        <div className="space-y-6">
          <div className="flex flex-wrap justify-between gap-2 text-sm text-stone-600">
            <span>QuickBooks customer: {inv.qbo_customer_name ?? <span className="text-amber-700">not linked</span>}</span>
            <span className="text-lg font-semibold text-stone-900">{money(inv.total_cents)}</span>
          </div>
          {!closed && !locked && <p className="rounded bg-stone-50 px-3 py-2 text-sm text-stone-600">The month is still open, so totals can change.</p>}
          {inv.sections.map((s) => (
            <section key={s.engagement_id}>
              <div className="mb-2 flex items-baseline justify-between border-b border-stone-200 pb-1">
                <h4 className="font-semibold">{s.engagement_name}{s.po_code && <span className="font-normal text-stone-500"> ({s.po_code})</span>}</h4>
                <span className="text-xs text-stone-500">{s.billing_model === 'fixed_fee' ? (s.fee_month ? `Fee for ${monthLabel(s.fee_month)}: ${money(s.monthly_fee_cents)}` : 'No fee on this invoice (outside the term)') : `Rounded up to ${s.rounding_minutes === 1 ? 'the minute' : `${s.rounding_minutes} min`}`}</span>
              </div>
              <Table>
                <thead><tr><th>Date</th><th>Person</th><th>Work type / task</th><th>Notes</th><th className="text-right!">Hours</th><th className="text-right!">Billed</th><th className="text-right!">Rate</th><th className="text-right!">Amount</th>{!locked && <th />}</tr></thead>
                <tbody>
                  {s.lines.map((l) => (
                    <tr key={l.entry_id} className={cx(!l.billable && 'text-stone-400 line-through decoration-stone-300')}>
                      <td className="whitespace-nowrap">{l.date}</td>
                      <td className="whitespace-nowrap">{l.person}</td>
                      <td>{l.work_type} / {l.task}</td>
                      <td className="max-w-sm">{l.notes}{l.warnings.map((w) => <span key={w}> <Badge tone="amber">{w}</Badge></span>)}</td>
                      <td className="tabular text-right">{l.hours.toFixed(2)}</td>
                      <td className="tabular text-right">{l.billed_hours.toFixed(2)}{l.written_down && <span title="Written down"> ✎</span>}</td>
                      <td className="tabular text-right">{s.billing_model === 'fixed_fee' ? '' : money(l.rate_cents)}</td>
                      <td className="tabular text-right">{s.billing_model === 'fixed_fee' ? '' : money(l.amount_cents)}</td>
                      {!locked && (
                        <td className="whitespace-nowrap text-right">
                          <Button size="sm" variant="ghost" onClick={() => adjust(l, { billable: !l.billable }, l.billable ? 'Marked non-billable' : 'Marked billable')}>{l.billable ? 'No charge' : 'Bill'}</Button>
                          {l.billable && <WriteDown line={l} onSave={(minutes) => adjust(l, { bill_minutes_override: minutes }, 'Billed hours updated')} />}
                        </td>
                      )}
                    </tr>
                  ))}
                  {s.expenses.map((x) => (
                    <tr key={`x${x.expense_id}`}>
                      <td>{x.date}</td><td>{x.person}</td><td className="capitalize">Expense: {x.category}</td><td>{x.notes}</td><td /><td /><td />
                      <td className="tabular text-right">{money(x.amount_cents)}</td>{!locked && <td />}
                    </tr>
                  ))}
                </tbody>
              </Table>
              <div className="mt-2 text-right text-sm">
                Subtotal: <span className="tabular">{s.billed_hours_total.toFixed(2)} h</span> · <span className="tabular font-semibold">{money(s.total_cents)}</span>
              </div>
            </section>
          ))}
          <QboPreview inv={inv} locked={locked} onSaved={() => setRefresh((n) => n + 1)} />
        </div>
      )}
    </Modal>
  );
}

/** The invoice exactly as it will be created in QuickBooks, plus the customer message. */
function QboPreview({ inv, locked, onSaved }: { inv: Invoice; locked: boolean; onSaved: () => void }) {
  const [memo, setMemo] = useState(inv.memo);
  const { busy, run } = useAction();
  useEffect(() => setMemo(inv.memo), [inv.memo]);
  const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  return (
    <section className="rounded-lg border border-stone-200 bg-stone-50 p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold">As it will appear in QuickBooks</h4>
        <span className="text-xs text-stone-500">Invoice date {inv.qbo_txn_date}</span>
      </div>
      {inv.qbo_problems.map((p) => <p key={p} className="mb-2 text-sm text-amber-800">{p}</p>)}
      <Table>
        <thead><tr><th>Product/service</th><th>Description</th><th className="text-right!">Qty</th><th className="text-right!">Rate</th><th className="text-right!">Amount</th></tr></thead>
        <tbody>
          {inv.qbo_lines.map((l, i) => (
            <tr key={i}>
              <td className="whitespace-nowrap">{l.item}</td>
              <td>{l.description}</td>
              <td className="tabular text-right">{Number(l.qty.toFixed(7))}</td>
              <td className="tabular text-right">{usd(l.rate)}</td>
              <td className="tabular text-right">{usd(l.amount)}</td>
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="mt-3">
        <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-stone-500">Message on invoice</span>
        <Textarea rows={2} value={memo} disabled={locked} onChange={(e) => setMemo(e.target.value)} placeholder="Shown to the client on the invoice" />
        {!locked && memo !== inv.memo && (
          <div className="mt-2 flex justify-end">
            <Button size="sm" variant="primary" busy={busy} onClick={() => run(async () => { await api.put(`/monthend/${inv.month}/invoice/${inv.key}/memo`, { memo }); onSaved(); }, 'Message saved')}>Save message</Button>
          </div>
        )}
      </div>
    </section>
  );
}

function WriteDown({ line, onSave }: { line: Line; onSave: (minutes: number | null) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(line.billed_hours.toFixed(2));
  if (!open) return <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Adjust</Button>;
  return (
    <span className="inline-flex items-center gap-1">
      <Input className="w-20 py-1" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Billed hours" />
      <Button size="sm" onClick={() => { setOpen(false); onSave(Math.round(Number(value) * 60)); }}>Save</Button>
      {line.written_down && <Button size="sm" variant="ghost" onClick={() => { setOpen(false); onSave(null); }}>Reset</Button>}
    </span>
  );
}

// ------------------------------------------------------------------ contractor check

interface Person { user_id: number; worker: string; hours: number; pay_cents: number; expense_cents: number; late_entries: number; missing_pay_rate: boolean; lines: { client: string; engagement: string; hours: number; pay_rate_cents: number; pay_cents: number }[]; approval: { approved_at: string; approved_by_name: string; note: string; hours: number; pay_cents: number } | null }

interface BillRow { user_id: number; name: string; bills_as: string; minutes: number; total_cents: number; status: 'submitted' | 'approved' | 'returned'; submitted_at: string; note: string; return_reason: string | null; reviewed_by_name: string | null }

function ContractorCheck({ month }: { month: string }) {
  const [refresh, setRefresh] = useState(0);
  const [data, error, , loading] = useLoad(() => api.get<{ people: Person[] }>(`/monthend/${month}/contractors`), [month, refresh]);
  const [bills] = useLoad(() => api.get<BillRow[]>(`/admin/bills?month=${month}`), [month, refresh]);
  const { run } = useAction();
  const reload = () => setRefresh((n) => n + 1);
  const approve = (p: Person) => {
    const note = prompt(`Mark ${p.worker}'s invoice as matching ${p.hours.toFixed(2)} h / ${money(p.pay_cents + p.expense_cents)}? Optional note:`, '');
    if (note === null) return;
    run(async () => { await api.post(`/monthend/${month}/contractors/${p.user_id}/approve`, { note }); reload(); }, 'Marked as matched');
  };
  const undo = (p: Person) => run(async () => { await api.del(`/monthend/${month}/contractors/${p.user_id}/approve`); reload(); });
  const approveBill = (b: BillRow) => {
    if (!confirm(`Approve the bill from ${b.bills_as} for ${money(b.total_cents)}?`)) return;
    run(async () => { await api.post(`/admin/bills/${b.user_id}/${month}/approve`); reload(); }, 'Bill approved');
  };
  const returnBill = (b: BillRow) => {
    const reason = prompt(`Send ${b.name}'s bill back? Their ${monthLabel(month)} time unlocks and they get an email. What needs to change?`, '');
    if (reason === null) return;
    run(async () => { await api.post(`/admin/bills/${b.user_id}/${month}/return`, { reason }); reload(); }, 'Bill sent back');
  };
  const billFor = (userId: number) => bills?.find((b) => b.user_id === userId) ?? null;
  return (
    <Card title="Compare each contractor's bill to their logged time">
      <ErrorNote error={error} />
      {loading && !data ? <Spinner /> : !data?.people.length ? <Empty>No contractor time this month.</Empty> : (
        <Table>
          <thead><tr><th>Person</th><th>By engagement</th><th className="text-right!">Hours</th><th className="text-right!">Pay</th><th className="text-right!">Expenses</th><th className="text-right!">Should bill</th><th>Bill</th><th>Check</th></tr></thead>
          <tbody>
            {data.people.map((p) => {
              const changed = p.approval && (Math.abs(p.approval.hours - p.hours) > 0.001 || p.approval.pay_cents !== p.pay_cents);
              const bill = billFor(p.user_id);
              return (
                <tr key={p.user_id} className="align-top">
                  <td className="font-medium">{p.worker}{p.missing_pay_rate && <div><Badge tone="amber">Missing pay rate</Badge></div>}{p.late_entries > 0 && <div><Badge tone="amber">{p.late_entries} late</Badge></div>}</td>
                  <td className="text-xs text-stone-600">{p.lines.map((l, i) => <div key={i}>{l.client} / {l.engagement}: {l.hours} h × {money(l.pay_rate_cents)} = {money(l.pay_cents)}</div>)}</td>
                  <td className="tabular text-right">{p.hours.toFixed(2)}</td>
                  <td className="tabular text-right">{money(p.pay_cents)}</td>
                  <td className="tabular text-right">{money(p.expense_cents)}</td>
                  <td className="tabular text-right font-semibold">{money(p.pay_cents + p.expense_cents)}</td>
                  <td className="text-xs">
                    {!bill ? <span className="text-stone-400">Not submitted</span> : (
                      <div className="space-y-1">
                        <Badge tone={BILL_STATUS[bill.status][1]}>{BILL_STATUS[bill.status][0]}</Badge>
                        <div className="text-stone-600">{bill.bills_as}: {money(bill.total_cents)}</div>
                        {bill.total_cents !== p.pay_cents + p.expense_cents && bill.status !== 'returned' && <div><Badge tone="amber">Time changed since</Badge></div>}
                        {bill.note && <div className="text-stone-600">“{bill.note}”</div>}
                        {bill.status === 'returned' && bill.return_reason && <div className="text-stone-500">Why: {bill.return_reason}</div>}
                        <div className="flex flex-wrap gap-1">
                          <a className="text-brand-700 underline" href={`#/bill?user=${bill.user_id}&month=${month}`}>View</a>
                          {bill.status === 'submitted' && <Button size="sm" variant="primary" onClick={() => approveBill(bill)}>Approve</Button>}
                          {bill.status !== 'returned' && <Button size="sm" variant="ghost" onClick={() => returnBill(bill)}>Send back</Button>}
                        </div>
                      </div>
                    )}
                  </td>
                  <td>
                    {p.approval ? (
                      <div className="space-y-1 text-xs">
                        <Badge tone={changed ? 'amber' : 'green'}>{changed ? 'Changed since matched' : 'Matched'}</Badge>
                        <div className="text-stone-500">{p.approval.approved_by_name}, {p.approval.approved_at.slice(0, 10)}</div>
                        {p.approval.note && <div className="text-stone-600">{p.approval.note}</div>}
                        <Button size="sm" variant="ghost" onClick={() => undo(p)}>Undo</Button>
                      </div>
                    ) : <Button size="sm" variant="primary" onClick={() => approve(p)}>Mark matched</Button>}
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
