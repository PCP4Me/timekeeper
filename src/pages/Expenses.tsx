/** Expense capture with receipt upload. */
import { useState } from 'react';
import { api, qs } from '../api';
import { useApp } from '../state';
import type { Expense } from '../types';
import { Badge, Button, Card, Checkbox, Empty, ErrorNote, Field, Input, Select, Spinner, Table, Textarea, useAction, useLoad } from '../components/ui';
import { SearchSelect } from '../components/SearchSelect';
import { addDays, centsToInput, money, niceDate } from '../format';

const CATEGORIES = [
  { value: 'mileage', label: 'Mileage' },
  { value: 'airfare', label: 'Airfare' },
  { value: 'lodging', label: 'Lodging' },
  { value: 'meals', label: 'Meals' },
  { value: 'other', label: 'Other' },
] as const;

export function ExpensesPanel() {
  const { me } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<Expense | null>(null);
  const from = addDays(me.today, -90);
  const [data, error, , loading] = useLoad(() => api.get<{ expenses: Expense[] }>(`/expenses${qs({ from, to: me.today })}`), [refresh]);
  const { run } = useAction();

  const remove = (x: Expense) => {
    if (!confirm(`Delete this ${x.category} expense of ${money(x.amount_cents)}?`)) return;
    run(async () => { await api.del(`/expenses/${x.id}`); setRefresh((n) => n + 1); }, 'Expense deleted');
  };

  return (
    <div className="space-y-5">
      <ExpenseForm key={editing?.id ?? 'new'} editing={editing} onDone={() => { setEditing(null); setRefresh((n) => n + 1); }} />
      <Card title="My expenses (last 90 days)">
        <ErrorNote error={error} />
        {loading && !data ? <Spinner /> : !data?.expenses.length ? <Empty>No expenses yet.</Empty> : (
          <Table>
            <thead><tr><th>Date</th><th>Client / engagement</th><th>Category</th><th>Notes</th><th className="text-right!">Amount</th><th /></tr></thead>
            <tbody>
              {data.expenses.map((x) => (
                <tr key={x.id}>
                  <td className="whitespace-nowrap">{niceDate(x.expense_date)}</td>
                  <td>{x.client_name} / {x.engagement_name}</td>
                  <td className="capitalize">
                    {x.category}{x.miles ? ` (${x.miles} mi)` : ''}
                    <div className="mt-0.5 flex gap-1">
                      {x.rebillable ? <Badge tone="teal">Rebill</Badge> : null}
                      {x.status === 'billed' && <Badge tone="blue">Billed</Badge>}
                    </div>
                  </td>
                  <td className="max-w-xs text-stone-600">{x.notes}</td>
                  <td className="tabular text-right">{money(x.amount_cents)}</td>
                  <td className="whitespace-nowrap text-right">
                    {x.receipt_key && <a className="mr-2 text-sm text-brand-700 underline" href={`/api/expenses/${x.id}/receipt`} target="_blank" rel="noreferrer">Receipt</a>}
                    {x.status === 'open' && (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(x)}>Edit</Button>
                        <Button size="sm" variant="ghost" onClick={() => remove(x)}>Delete</Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function ExpenseForm({ editing, onDone }: { editing: Expense | null; onDone: () => void }) {
  const { me, catalog } = useApp();
  const [date, setDate] = useState(editing?.expense_date ?? me.today);
  const [engagementId, setEngagementId] = useState<number | null>(editing?.engagement_id ?? null);
  const [category, setCategory] = useState<string>(editing?.category ?? 'mileage');
  const [miles, setMiles] = useState(editing?.miles ? String(editing.miles) : '');
  const [amount, setAmount] = useState(editing && editing.category !== 'mileage' ? centsToInput(editing.amount_cents) : '');
  const [notes, setNotes] = useState(editing?.notes ?? '');
  const [rebillable, setRebillable] = useState(editing ? !!editing.rebillable : true);
  const [file, setFile] = useState<File | null>(null);
  const { busy, run } = useAction();

  const clientName = new Map(catalog.clients.map((c) => [c.id, c.name]));
  const engagementOptions = catalog.engagements
    .filter((e) => e.active && clientName.has(e.client_id))
    .map((e) => ({ value: e.id, label: `${clientName.get(e.client_id)} / ${e.name}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const rate = editing?.mileage_rate_cents ?? me.settings.mileage_rate_cents;
  const mileageAmount = miles ? Math.round(Number(miles) * rate) : 0;

  const save = () =>
    run(async () => {
      const form = new FormData();
      form.set('expense_date', date);
      form.set('engagement_id', String(engagementId));
      form.set('category', category);
      if (category === 'mileage') form.set('miles', miles);
      else form.set('amount', amount);
      form.set('notes', notes);
      form.set('rebillable', String(rebillable));
      if (file) {
        // Sent as base64 text: Cloudflare's firewall blocks raw binary uploads.
        form.set('receipt_b64', await fileToBase64(file));
        form.set('receipt_name', file.name);
        form.set('receipt_type', receiptType(file));
      }
      if (editing) await api.patch(`/expenses/${editing.id}`, form);
      else await api.post('/expenses', form);
      onDone();
    }, editing ? 'Expense updated' : 'Expense saved');

  const valid = engagementId && (category === 'mileage' ? Number(miles) > 0 : Number(amount) > 0);

  return (
    <Card title={editing ? 'Edit expense' : 'Add an expense'} actions={editing && <Button size="sm" variant="ghost" onClick={onDone}>Cancel edit</Button>}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Date"><Input type="date" value={date} max={me.today} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Client / engagement" className="lg:col-span-2">
          <SearchSelect options={engagementOptions} value={engagementId} onChange={setEngagementId} placeholder="Choose engagement" />
        </Field>
        <Field label="Category">
          <Select value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </Select>
        </Field>
        {category === 'mileage' ? (
          <Field label="Miles" hint={`${(rate / 100).toFixed(3).replace(/0$/, '')} per mile = ${money(mileageAmount)}`}>
            <Input type="number" min="0" step="0.1" value={miles} onChange={(e) => setMiles(e.target.value)} />
          </Field>
        ) : (
          <Field label="Amount ($)"><Input inputMode="decimal" value={amount} placeholder="0.00" onChange={(e) => setAmount(e.target.value)} /></Field>
        )}
        <Field label="Receipt" help="Attach a photo or PDF of the receipt. On a phone you can take the picture right here. Receipts go to QuickBooks with the client invoice." hint={editing?.receipt_name ? `Current: ${editing.receipt_name}` : 'Photo or PDF, up to 10 MB'}>
          <Input type="file" accept="image/*,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
        <Field label="Notes" className="lg:col-span-2"><Textarea rows={1} value={notes} placeholder="e.g. Round trip to Queens for kickoff" onChange={(e) => setNotes(e.target.value)} /></Field>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <Checkbox label="Bill this expense to the client (it shows on their invoice)" checked={rebillable} onChange={setRebillable} />
        <Button variant="primary" disabled={!valid} busy={busy} onClick={save}>{editing ? 'Save changes' : 'Save expense'}</Button>
      </div>
    </Card>
  );
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Some browsers leave the type blank (HEIC on Macs); fill it in from the name. */
function receiptType(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase();
  const byExt: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', webp: 'image/webp' };
  return byExt[ext ?? ''] ?? '';
}
