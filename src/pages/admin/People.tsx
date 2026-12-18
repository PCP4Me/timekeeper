/** Admin: people, their pay and bill rates, reminder settings, and date unlocks. */
import { useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, User } from '../../types';
import { Badge, Button, Card, Checkbox, Empty, Field, Input, Modal, Select, Spinner, Table, Textarea, useAction, useLoad } from '../../components/ui';
import { money, niceDate, centsToInput } from '../../format';
import { DayPicker, WEEKDAYS } from './Settings';

type RateKind = 'pay' | 'bill';
interface PayRate { id: number; user_id: number; user_name: string; client_id: number; client_name: string; engagement_id: number | null; engagement_name: string | null; rate_cents: number }
interface Unlock { id: number; user_name: string; work_date: string; reason: string; expires_at: string; created_by_name: string }

export default function People() {
  const { me } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [users] = useLoad(() => api.get<User[]>('/users'), [refresh]);
  const [rates] = useLoad(() => api.get<PayRate[]>('/pay-rates'), [refresh]);
  const [billRates] = useLoad(() => api.get<PayRate[]>('/bill-rates'), [refresh]);
  const [unlocks] = useLoad(() => api.get<Unlock[]>('/unlocks'), [refresh]);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), []);
  const [editUser, setEditUser] = useState<Partial<User> | null>(null);
  const [rateFor, setRateFor] = useState<{ user: User; kind: RateKind; rate?: PayRate } | null>(null);
  const [unlockFor, setUnlockFor] = useState<User | null>(null);
  const { run } = useAction();
  const reload = () => setRefresh((n) => n + 1);

  if (!users || !rates || !billRates || !cat) return <Spinner />;
  const visible = users.filter((u) => u.active || !u.email.endsWith('@minutedock-import.local'));
  return (
    <div className="space-y-5">
      <Card title="People" actions={<Button variant="primary" size="sm" onClick={() => setEditUser({ name: '', email: '', role: 'contractor', active: 1, reminders_enabled: 1 })}>Add person</Button>}>
        <p className="mb-3 text-sm text-stone-600">Email must match the person's Microsoft 365 sign-in. Turning someone off here, or in Microsoft 365, ends their access.</p>
        <Table>
          <thead><tr><th>Name</th><th>Role</th><th>Pay rates (cost)</th><th>Bill rates (client)</th><th /></tr></thead>
          <tbody>
            {visible.map((u) => {
              const mine = rates.filter((r) => r.user_id === u.id);
              const billed = billRates.filter((r) => r.user_id === u.id);
              const list = (rows: PayRate[], kind: RateKind) => rows.map((r) => (
                <div key={r.id}>
                  <button className="text-left hover:underline" onClick={() => setRateFor({ user: u, kind, rate: r })}>{r.client_name}{r.engagement_name ? ` / ${r.engagement_name}` : ''}: <span className="tabular font-medium">{money(r.rate_cents)}/h</span></button>
                </div>
              ));
              const days = u.reminder_days ? (JSON.parse(u.reminder_days) as number[]).map((d) => WEEKDAYS.find(([n]) => n === d)?.[1]).join(' ') : null;
              return (
                <tr key={u.id} className="align-top">
                  <td>
                    <div className="font-medium">{u.name} {!u.active && <Badge>Off</Badge>} {!u.reminders_enabled && u.active ? <Badge>No reminders</Badge> : null}</div>
                    <div className="text-xs text-stone-500">{u.email}</div>
                    {u.reminders_enabled && (u.reminder_time || days) ? <div className="text-xs text-stone-500">Reminder {u.reminder_time ?? 'at company time'}{days ? ` on ${days}` : ''}</div> : null}
                  </td>
                  <td>{u.role === 'admin' ? <Badge tone="teal">Admin</Badge> : 'Contractor'}</td>
                  <td className="text-sm">
                    {list(mine, 'pay')}
                    {u.default_pay_rate_cents ? <div className="text-stone-600">Everything else: <span className="tabular font-medium">{money(u.default_pay_rate_cents)}/h</span></div> : null}
                    {!mine.length && !u.default_pay_rate_cents && <span className="text-amber-700">No pay rates</span>}
                    <button className="mt-1 block text-xs text-brand-700 hover:underline" onClick={() => setRateFor({ user: u, kind: 'pay' })}>+ Add pay rate</button>
                  </td>
                  <td className="text-sm">
                    {billed.length ? list(billed, 'bill') : <span className="text-stone-500">Client or engagement rate</span>}
                    <button className="mt-1 block text-xs text-brand-700 hover:underline" onClick={() => setRateFor({ user: u, kind: 'bill' })}>+ Add bill rate</button>
                  </td>
                  <td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => setUnlockFor(u)}>Unlock dates</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditUser(u)}>Edit</Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <Card title="Active unlocks">
        {!unlocks?.length ? <Empty>No dates are unlocked right now.</Empty> : (
          <Table>
            <thead><tr><th>Person</th><th>Date</th><th>Reason</th><th>Expires</th><th>By</th><th /></tr></thead>
            <tbody>
              {unlocks.map((u) => (
                <tr key={u.id}>
                  <td>{u.user_name}</td><td>{niceDate(u.work_date)}</td><td>{u.reason}</td>
                  <td>{new Date(u.expires_at).toLocaleString()}</td><td>{u.created_by_name}</td>
                  <td className="text-right"><Button size="sm" variant="ghost" onClick={() => run(async () => { await api.del(`/unlocks/${u.id}`); reload(); }, 'Locked again')}>Lock</Button></td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {editUser && <UserModal user={editUser} selfId={me.user.id} onClose={() => setEditUser(null)} onDone={() => { setEditUser(null); reload(); }} />}
      {rateFor && <RateModal kind={rateFor.kind} user={rateFor.user} rate={rateFor.rate} catalog={cat} onClose={() => setRateFor(null)} onDone={() => { setRateFor(null); reload(); }} />}
      {unlockFor && <UnlockModal user={unlockFor} today={me.today} onClose={() => setUnlockFor(null)} onDone={() => { setUnlockFor(null); reload(); }} />}
    </div>
  );
}

function UserModal({ user, selfId, onClose, onDone }: { user: Partial<User>; selfId: number; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(user.name ?? '');
  const [email, setEmail] = useState(user.email ?? '');
  const [role, setRole] = useState(user.role ?? 'contractor');
  const [active, setActive] = useState(user.active !== 0);
  const [reminders, setReminders] = useState(user.reminders_enabled !== 0);
  const [defaultPay, setDefaultPay] = useState(centsToInput(user.default_pay_rate_cents));
  const [ownSchedule, setOwnSchedule] = useState(!!(user.reminder_time || user.reminder_days));
  const [remTime, setRemTime] = useState(user.reminder_time ?? '16:30');
  const [remDays, setRemDays] = useState<number[]>(user.reminder_days ? JSON.parse(user.reminder_days) : [1, 2, 3, 4, 5]);
  const { busy, run } = useAction();
  const save = () => run(async () => {
    const body = {
      name, email, role, active, reminders_enabled: reminders, default_pay_rate: defaultPay || null,
      reminder_time: ownSchedule ? remTime : null, reminder_days: ownSchedule ? remDays : null,
    };
    if (user.id) await api.patch(`/users/${user.id}`, body); else await api.post('/users', body);
    onDone();
  }, 'Saved');
  return (
    <Modal open title={user.id ? `Edit ${user.name}` : 'Add person'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Microsoft 365 email"><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Role" hint="Admins see every rate, everyone's time, and month end.">
          <Select value={role} disabled={user.id === selfId} onChange={(e) => setRole(e.target.value as 'admin' | 'contractor')}>
            <option value="contractor">Contractor</option>
            <option value="admin">Admin</option>
          </Select>
        </Field>
        <Field label="Default pay rate ($/hour)" hint="Cost for any client without its own pay rate, e.g. Marc at $400. Blank = none.">
          <Input inputMode="decimal" value={defaultPay} onChange={(e) => setDefaultPay(e.target.value)} />
        </Field>
        <Checkbox label="Reminder emails when no time is logged" checked={reminders} onChange={setReminders} />
        {reminders && (
          <div className="space-y-2 pl-6">
            <Checkbox label="Use a different time or days from the company setting" checked={ownSchedule} onChange={setOwnSchedule} />
            {ownSchedule && (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="At"><Input type="time" value={remTime} onChange={(e) => setRemTime(e.target.value)} /></Field>
                <DayPicker value={remDays} onChange={setRemDays} />
              </div>
            )}
          </div>
        )}
        <Checkbox label="Active (can sign in)" checked={active} disabled={user.id === selfId} onChange={setActive} />
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!name.trim() || !email.includes('@')} busy={busy} onClick={save}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function RateModal({ kind, user, rate, catalog, onClose, onDone }: { kind: RateKind; user: User; rate?: PayRate; catalog: Catalog; onClose: () => void; onDone: () => void }) {
  const label = kind === 'pay' ? 'Pay rate' : 'Bill rate';
  const path = kind === 'pay' ? '/pay-rates' : '/bill-rates';
  const first = user.name.split(' ')[0];
  const clients = catalog.clients.filter((c) => c.active || c.id === rate?.client_id);
  const [selected, setSelected] = useState<Set<number>>(() => new Set(rate ? [rate.client_id] : []));
  const [filter, setFilter] = useState('');
  const [engagementId, setEngagementId] = useState(rate?.engagement_id ? String(rate.engagement_id) : '');
  const [value, setValue] = useState(rate ? (rate.rate_cents / 100).toFixed(2) : '');
  const [applyOpen, setApplyOpen] = useState(false);
  const { busy, run } = useAction();
  const ids = [...selected];
  const single = ids.length === 1 ? ids[0] : null;
  const engs = single ? catalog.engagements.filter((e) => e.client_id === single) : [];
  const shown = clients.filter((c) => c.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const toggle = (id: number, on: boolean) => {
    setSelected((cur) => { const next = new Set(cur); if (on) next.add(id); else next.delete(id); return next; });
    setEngagementId('');
  };
  const save = () => run(async () => {
    await api.put(path, { user_id: user.id, client_ids: ids, engagement_id: single ? engagementId || null : null, rate: value, apply_to_open_entries: applyOpen });
    onDone();
  }, ids.length > 1 ? `${label} saved for ${ids.length} clients` : `${label} saved`);
  return (
    <Modal open title={`${label} for ${user.name}`} onClose={onClose}>
      {kind === 'bill' && <p className="mb-3 text-sm text-stone-600">What the client is billed per hour when {first} does the work, as in MinuteDock. It wins over the client, engagement and work type rates.</p>}
      {kind === 'pay' && (
        <p className="mb-3 rounded bg-brand-50 px-3 py-2 text-sm text-brand-800">
          {user.default_pay_rate_cents
            ? <>{first}'s default pay rate is <b>{money(user.default_pay_rate_cents)}/h</b> and already covers every client. Add a client rate here only where it differs.</>
            : <>Same rate for every client? Set it once as the <b>Default pay rate</b> under Edit. Client rates here override it.</>}
        </p>
      )}
      <div className="space-y-3">
        {rate ? (
          <Field label="Client"><Input value={clients.find((c) => c.id === rate.client_id)?.name ?? ''} disabled /></Field>
        ) : (
          <Field label={`Clients (${ids.length} selected)`}>
            <div className="mb-2 flex items-center gap-2">
              <Input className="min-w-0 flex-1 py-1" placeholder="Filter clients" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <Button size="sm" onClick={() => { setSelected(new Set([...selected, ...shown.map((c) => c.id)])); setEngagementId(''); }}><span className="whitespace-nowrap">Select all{filter ? ' shown' : ''}</span></Button>
              <Button size="sm" variant="ghost" onClick={() => { setSelected(new Set()); setEngagementId(''); }}>Clear</Button>
            </div>
            <div className="max-h-56 space-y-1 overflow-y-auto rounded border border-stone-200 p-2">
              {shown.map((c) => <div key={c.id} className="block"><Checkbox label={c.name} checked={selected.has(c.id)} onChange={(on) => toggle(c.id, on)} /></div>)}
              {!shown.length && <p className="text-sm text-stone-400">No clients match.</p>}
            </div>
          </Field>
        )}
        <Field label="Engagement" hint={single ? "Leave as 'All engagements' unless this engagement differs." : 'Pick a single client to set a rate for one engagement.'}>
          <Select value={engagementId} disabled={!!rate || !single} onChange={(e) => setEngagementId(e.target.value)}>
            <option value="">All engagements</option>
            {engs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </Field>
        <Field label="Rate ($/hour)"><Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        <Checkbox label={`Also re-price this person's unbilled entries in open months`} checked={applyOpen} onChange={setApplyOpen} />
        <p className="text-xs text-stone-500">Otherwise the new rate applies to entries saved from now on. Past entries keep the rate they were saved with.</p>
        <div className="flex justify-between gap-2 pt-2">
          {rate ? <Button variant="danger" onClick={() => confirm(`Remove this ${label.toLowerCase()}?`) && run(async () => { await api.del(`${path}/${rate.id}`); onDone(); }, `${label} removed`)}>Remove</Button> : <span />}
          <span className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!ids.length || !value} busy={busy} onClick={save}>{ids.length > 1 ? `Save for ${ids.length} clients` : 'Save'}</Button>
          </span>
        </div>
      </div>
    </Modal>
  );
}

function UnlockModal({ user, today, onClose, onDone }: { user: User; today: string; onClose: () => void; onDone: () => void }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [days, setDays] = useState('3');
  const [reason, setReason] = useState('');
  const { busy, run } = useAction();
  return (
    <Modal open title={`Unlock dates for ${user.name}`} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-stone-600">Lets {user.name.split(' ')[0]} add or change time on dates outside the entry window. Closed months still need reopening first.</p>
        <div className="grid grid-cols-3 gap-3">
          <Field label="From"><Input type="date" max={today} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To (optional)"><Input type="date" max={today} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Field label="Open for (days)"><Input type="number" min="1" max="30" value={days} onChange={(e) => setDays(e.target.value)} /></Field>
        </div>
        <Field label="Reason (saved to the audit log)"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!from || !reason.trim()} busy={busy} onClick={() => run(async () => { await api.post('/unlocks', { user_id: user.id, from_date: from, to_date: to || from, expires_in_days: Number(days), reason }); onDone(); }, 'Dates unlocked')}>Unlock</Button>
        </div>
      </div>
    </Modal>
  );
}
