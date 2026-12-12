/** Admin: clients and their engagements (billing terms, rates, budgets, work types offered). */
import { useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, Client, Engagement } from '../../types';
import { Badge, Button, Card, Checkbox, Empty, Field, Input, Modal, Select, Spinner, Table, useAction, useLoad } from '../../components/ui';
import { centsToInput, money } from '../../format';

const ROUNDING = [[1, 'Exact minutes'], [6, '6 min (tenth of an hour)'], [15, '15 min (quarter hour)']] as const;

export default function Clients() {
  const { reloadCatalog } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), [refresh]);
  const [qboCustomers] = useLoad(() => api.get<{ id: string; name: string }[]>('/qbo/customers').catch(() => [] as { id: string; name: string }[]), []);
  const [editClient, setEditClient] = useState<Partial<Client> | null>(null);
  const [editEng, setEditEng] = useState<Partial<Engagement> | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const done = () => { setEditClient(null); setEditEng(null); setRefresh((n) => n + 1); reloadCatalog(); };

  if (!cat) return <Spinner />;
  const clients = cat.clients.filter((c) => showInactive || c.active);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Checkbox label="Show inactive" checked={showInactive} onChange={setShowInactive} />
        <Button variant="primary" onClick={() => setEditClient({ name: '', bill_rate_cents: 0, rounding_minutes: 15, invoice_layout: 'combined', active: 1 })}>Add client</Button>
      </div>
      {!clients.length && <Empty>No clients yet.</Empty>}
      {clients.map((c) => {
        const engs = cat.engagements.filter((e) => e.client_id === c.id && (showInactive || e.active));
        return (
          <Card
            key={c.id}
            title={<span className="flex items-center gap-2">{c.name}{!c.active && <Badge>Inactive</Badge>}</span>}
            actions={
              <>
                <span className="text-xs text-stone-500">{money(c.bill_rate_cents)}/h · {ROUNDING.find((r) => r[0] === c.rounding_minutes)?.[1]} · {c.invoice_layout === 'combined' ? 'One invoice' : 'Invoice per engagement'} · QB: {c.qbo_customer_name ?? 'not linked'}</span>
                <Button size="sm" onClick={() => setEditClient(c)}>Edit client</Button>
                <Button size="sm" onClick={() => setEditEng({ client_id: c.id, name: '', billing_model: 'hourly', active: 1 })}>Add engagement</Button>
              </>
            }
          >
            {!engs.length ? <Empty>No engagements. Add one so people can log time to this client.</Empty> : (
              <Table>
                <thead><tr><th>Engagement</th><th>PO / code</th><th>Billing</th><th>Rate</th><th>Limit</th><th>Dates</th><th /></tr></thead>
                <tbody>
                  {engs.map((e) => (
                    <tr key={e.id}>
                      <td className="font-medium">{e.name} {!e.active && <Badge>Inactive</Badge>}</td>
                      <td>{e.po_code}</td>
                      <td>{e.billing_model === 'fixed_fee' ? <Badge tone="teal">Fixed {money(e.monthly_fee_cents)}/mo</Badge> : 'Hourly'}</td>
                      <td>{e.bill_rate_cents ? `${money(e.bill_rate_cents)}/h` : <span className="text-stone-400">client rate</span>}</td>
                      <td className="text-xs">
                        {e.billing_model === 'fixed_fee'
                          ? `${e.target_margin_pct ?? 0}% margin, ceiling ${money(Math.round((e.monthly_fee_cents ?? 0) * (1 - (e.target_margin_pct ?? 0) / 100)))}`
                          : e.budget_cents ? `${money(e.budget_cents)}/mo` : e.budget_hours ? `${e.budget_hours} h/mo` : ''}
                      </td>
                      <td className="text-xs">{e.start_date ?? ''}{e.end_date ? ` to ${e.end_date}` : ''}</td>
                      <td className="text-right"><Button size="sm" variant="ghost" onClick={() => setEditEng(e)}>Edit</Button></td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        );
      })}
      {editClient && <ClientModal client={editClient} qboCustomers={qboCustomers ?? []} onClose={() => setEditClient(null)} onDone={done} />}
      {editEng && <EngagementModal eng={editEng} catalog={cat} onClose={() => setEditEng(null)} onDone={done} />}
    </div>
  );
}

function ClientModal({ client, qboCustomers, onClose, onDone }: { client: Partial<Client>; qboCustomers: { id: string; name: string }[]; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(client.name ?? '');
  const [rate, setRate] = useState(centsToInput(client.bill_rate_cents));
  const [rounding, setRounding] = useState(client.rounding_minutes ?? 15);
  const [layout, setLayout] = useState(client.invoice_layout ?? 'combined');
  const [qbo, setQbo] = useState(client.qbo_customer_id ?? '');
  const [active, setActive] = useState(client.active !== 0);
  const { busy, run } = useAction();
  const save = () =>
    run(async () => {
      const cust = qboCustomers.find((q) => q.id === qbo);
      const body = { name, bill_rate: rate, rounding_minutes: rounding, invoice_layout: layout, active, ...(qboCustomers.length || !qbo ? { qbo_customer_id: qbo || null, qbo_customer_name: cust?.name ?? null } : {}) };
      if (client.id) await api.patch(`/clients/${client.id}`, body);
      else await api.post('/clients', body);
      onDone();
    }, 'Client saved');
  return (
    <Modal open title={client.id ? `Edit ${client.name}` : 'Add client'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Default bill rate ($/hour)"><Input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></Field>
          <Field label="Billing rounding" hint="Each entry rounds up. Pay always uses exact minutes.">
            <Select value={rounding} onChange={(e) => setRounding(Number(e.target.value))}>{ROUNDING.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
          </Field>
        </div>
        <Field label="Invoices">
          <Select value={layout} onChange={(e) => setLayout(e.target.value as 'combined' | 'per_engagement')}>
            <option value="combined">One invoice a month, a section per engagement</option>
            <option value="per_engagement">A separate invoice for each engagement</option>
          </Select>
        </Field>
        <Field label="QuickBooks customer" hint={qboCustomers.length ? undefined : 'Connect QuickBooks in Settings to pick from your customer list'}>
          {qboCustomers.length ? (
            <Select value={qbo} onChange={(e) => setQbo(e.target.value)}>
              <option value="">Not linked</option>
              {qboCustomers.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
            </Select>
          ) : <Input value={client.qbo_customer_name ?? ''} disabled />}
        </Field>
        <Checkbox label="Active (people can log time to it)" checked={active} onChange={setActive} />
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!name.trim()} busy={busy} onClick={save}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function EngagementModal({ eng, catalog, onClose, onDone }: { eng: Partial<Engagement>; catalog: Catalog; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    name: eng.name ?? '', po_code: eng.po_code ?? '', billing_model: eng.billing_model ?? 'hourly',
    bill_rate: centsToInput(eng.bill_rate_cents), rounding_minutes: eng.rounding_minutes ? String(eng.rounding_minutes) : '',
    monthly_fee: centsToInput(eng.monthly_fee_cents), target_margin_pct: eng.target_margin_pct?.toString() ?? '20',
    shadow_rate: centsToInput(eng.shadow_rate_cents), budget_hours: eng.budget_hours?.toString() ?? '', budget: centsToInput(eng.budget_cents),
    start_date: eng.start_date ?? '', end_date: eng.end_date ?? '', fee_timing: eng.fee_timing ?? 'advance', active: eng.active !== 0,
  });
  const existing = catalog.engagement_work_types.filter((x) => x.engagement_id === eng.id);
  const [wts, setWts] = useState<Record<number, { on: boolean; rate: string }>>(() =>
    Object.fromEntries(catalog.work_types.map((w) => {
      const row = existing.find((x) => x.work_type_id === w.id);
      return [w.id, { on: eng.id ? !!row : !!w.active, rate: centsToInput(row?.bill_rate_cents) }];
    })),
  );
  const { busy, run } = useAction();
  const set = (p: Partial<typeof f>) => setF((cur) => ({ ...cur, ...p }));
  const fee = Number(f.monthly_fee) || 0;
  const ceiling = fee * (1 - (Number(f.target_margin_pct) || 0) / 100);

  const save = () =>
    run(async () => {
      const body = { ...f, client_id: eng.client_id, rounding_minutes: f.rounding_minutes || null };
      const saved = eng.id ? await api.patch<Engagement>(`/engagements/${eng.id}`, body) : await api.post<Engagement>('/engagements', body);
      await api.put(`/engagements/${saved.id}/work-types`, Object.entries(wts).filter(([, v]) => v.on).map(([id, v]) => ({ work_type_id: Number(id), bill_rate: v.rate || null })));
      onDone();
    }, 'Engagement saved');

  return (
    <Modal open wide title={eng.id ? `Edit ${eng.name}` : 'Add engagement'} onClose={onClose}>
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name"><Input value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. 2027 Payer Contracts" /></Field>
            <Field label="PO / budget code"><Input value={f.po_code} onChange={(e) => set({ po_code: e.target.value })} /></Field>
          </div>
          <Field label="Billing model">
            <Select value={f.billing_model} onChange={(e) => set({ billing_model: e.target.value as 'hourly' | 'fixed_fee' })}>
              <option value="hourly">Hourly</option>
              <option value="fixed_fee">Fixed monthly fee</option>
            </Select>
          </Field>
          {f.billing_model === 'fixed_fee' ? (
            <>
              <div className="grid grid-cols-3 gap-3">
                <Field label="Monthly fee ($)"><Input inputMode="decimal" value={f.monthly_fee} onChange={(e) => set({ monthly_fee: e.target.value })} /></Field>
                <Field label="Target margin %"><Input inputMode="decimal" value={f.target_margin_pct} onChange={(e) => set({ target_margin_pct: e.target.value })} /></Field>
                <Field label="Shadow rate ($/h)" hint="For the hours view"><Input inputMode="decimal" value={f.shadow_rate} onChange={(e) => set({ shadow_rate: e.target.value })} /></Field>
              </div>
              <Field label="Fee is billed" hint="In advance: December's fee goes out with November's hourly invoices, as MinuteDock did. The invoice line reads “name - SOW effective start date - month - month n/term”, using the start and end dates below.">
                <Select value={f.fee_timing} onChange={(e) => set({ fee_timing: e.target.value as 'advance' | 'arrears' })}>
                  <option value="advance">In advance (next month's fee)</option>
                  <option value="arrears">In arrears (this month's fee)</option>
                </Select>
              </Field>
              <p className="rounded bg-brand-50 px-3 py-2 text-sm text-brand-800">
                Contractor cost ceiling: <b>{money(Math.round(ceiling * 100))}</b> a month
                {Number(f.shadow_rate) > 0 && <> · about {(fee / Number(f.shadow_rate)).toFixed(0)} hours at the shadow rate</>}
              </p>
            </>
          ) : (
            <div className="grid grid-cols-3 gap-3">
              <Field label="Bill rate ($/h)" hint="Blank = client rate"><Input inputMode="decimal" value={f.bill_rate} onChange={(e) => set({ bill_rate: e.target.value })} /></Field>
              <Field label="Budget ($/month)" hint="Optional"><Input inputMode="decimal" value={f.budget} onChange={(e) => set({ budget: e.target.value })} /></Field>
              <Field label="or hours/month" hint="Optional"><Input inputMode="decimal" value={f.budget_hours} onChange={(e) => set({ budget_hours: e.target.value })} /></Field>
            </div>
          )}
          <Field label="Rounding" hint="Blank = use the client's setting">
            <Select value={f.rounding_minutes} onChange={(e) => set({ rounding_minutes: e.target.value })}>
              <option value="">Client setting</option>
              {ROUNDING.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date"><Input type="date" value={f.start_date} onChange={(e) => set({ start_date: e.target.value })} /></Field>
            <Field label="End date"><Input type="date" value={f.end_date} onChange={(e) => set({ end_date: e.target.value })} /></Field>
          </div>
          <Checkbox label="Active" checked={f.active} onChange={(v) => set({ active: v })} />
        </div>
        <div>
          <h4 className="mb-2 text-xs font-medium uppercase tracking-wide text-stone-500">Work types offered{f.billing_model === 'hourly' && ' and optional rate overrides'}</h4>
          <div className="max-h-96 space-y-1.5 overflow-y-auto rounded border border-stone-200 p-3">
            {catalog.work_types.filter((w) => w.active || wts[w.id]?.on).map((w) => (
              <div key={w.id} className="flex items-center justify-between gap-3">
                <Checkbox label={w.name} checked={!!wts[w.id]?.on} onChange={(on) => setWts((cur) => ({ ...cur, [w.id]: { ...cur[w.id], on } }))} />
                {f.billing_model === 'hourly' && wts[w.id]?.on && (
                  <Input className="w-28 py-1" placeholder="Rate $/h" value={wts[w.id].rate} onChange={(e) => setWts((cur) => ({ ...cur, [w.id]: { ...cur[w.id], rate: e.target.value } }))} />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!f.name.trim()} busy={busy} onClick={save}>Save engagement</Button>
      </div>
    </Modal>
  );
}
