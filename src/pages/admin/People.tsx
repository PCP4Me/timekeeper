/** Admin: people, their pay rates, and date unlocks. */
import { useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, User } from '../../types';
import { Badge, Button, Card, Checkbox, Empty, Field, Input, Modal, Select, Spinner, Table, Textarea, useAction, useLoad } from '../../components/ui';
import { money, niceDate } from '../../format';

interface PayRate { id: number; user_id: number; user_name: string; client_id: number; client_name: string; engagement_id: number | null; engagement_name: string | null; rate_cents: number }
interface Unlock { id: number; user_name: string; work_date: string; reason: string; expires_at: string; created_by_name: string }

export default function People() {
  const { me } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [users] = useLoad(() => api.get<User[]>('/users'), [refresh]);
  const [rates] = useLoad(() => api.get<PayRate[]>('/pay-rates'), [refresh]);
  const [unlocks] = useLoad(() => api.get<Unlock[]>('/unlocks'), [refresh]);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), []);
  const [editUser, setEditUser] = useState<Partial<User> | null>(null);
  const [rateFor, setRateFor] = useState<{ user: User; rate?: PayRate } | null>(null);
  const [unlockFor, setUnlockFor] = useState<User | null>(null);
  const { run } = useAction();
  const reload = () => setRefresh((n) => n + 1);

  if (!users || !rates || !cat) return <Spinner />;
  const visible = users.filter((u) => u.active || !u.email.endsWith('@minutedock-import.local'));
  return (
    <div className="space-y-5">
      <Card title="People" actions={<Button variant="primary" size="sm" onClick={() => setEditUser({ name: '', email: '', role: 'contractor', active: 1, reminders_enabled: 1 })}>Add person</Button>}>
        <p className="mb-3 text-sm text-stone-600">Email must match the person's Microsoft 365 sign-in. Turning someone off here, or in Microsoft 365, ends their access.</p>
        <Table>
          <thead><tr><th>Name</th><th>Role</th><th>Pay rates</th><th /></tr></thead>
          <tbody>
            {visible.map((u) => {
              const mine = rates.filter((r) => r.user_id === u.id);
              return (
                <tr key={u.id} className="align-top">
                  <td>
                    <div className="font-medium">{u.name} {!u.active && <Badge>Off</Badge>} {!u.reminders_enabled && u.active ? <Badge>No reminders</Badge> : null}</div>
                    <div className="text-xs text-stone-500">{u.email}</div>
                  </td>
                  <td>{u.role === 'admin' ? <Badge tone="teal">Admin</Badge> : 'Contractor'}</td>
                  <td className="text-sm">
                    {mine.length ? mine.map((r) => (
                      <div key={r.id} className="flex items-center gap-2">
                        <button className="text-left hover:underline" onClick={() => setRateFor({ user: u, rate: r })}>{r.client_name}{r.engagement_name ? ` / ${r.engagement_name}` : ''}: <span className="tabular font-medium">{money(r.rate_cents)}/h</span></button>
                      </div>
                    )) : <span className="text-amber-700">No pay rates</span>}
                    <button className="mt-1 text-xs text-brand-700 hover:underline" onClick={() => setRateFor({ user: u })}>+ Add pay rate</button>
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
      {rateFor && <PayRateModal user={rateFor.user} rate={rateFor.rate} catalog={cat} onClose={() => setRateFor(null)} onDone={() => { setRateFor(null); reload(); }} />}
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
  const { busy, run } = useAction();
  const save = () => run(async () => {
    const body = { name, email, role, active, reminders_enabled: reminders };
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
        <Checkbox label="4:30 PM reminder emails" checked={reminders} onChange={setReminders} />
        <Checkbox label="Active (can sign in)" checked={active} disabled={user.id === selfId} onChange={setActive} />
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!name.trim() || !email.includes('@')} busy={busy} onClick={save}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function PayRateModal({ user, rate, catalog, onClose, onDone }: { user: User; rate?: PayRate; catalog: Catalog; onClose: () => void; onDone: () => void }) {
  const [clientId, setClientId] = useState(rate?.client_id ? String(rate.client_id) : '');
  const [engagementId, setEngagementId] = useState(rate?.engagement_id ? String(rate.engagement_id) : '');
  const [value, setValue] = useState(rate ? (rate.rate_cents / 100).toFixed(2) : '');
  const [applyOpen, setApplyOpen] = useState(false);
  const { busy, run } = useAction();
  const engs = catalog.engagements.filter((e) => e.client_id === Number(clientId));
  const save = () => run(async () => {
    await api.put('/pay-rates', { user_id: user.id, client_id: clientId, engagement_id: engagementId || null, rate: value, apply_to_open_entries: applyOpen });
    onDone();
  }, 'Pay rate saved');
  return (
    <Modal open title={`Pay rate for ${user.name}`} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Client">
          <Select value={clientId} disabled={!!rate} onChange={(e) => { setClientId(e.target.value); setEngagementId(''); }}>
            <option value="">Choose…</option>
            {catalog.clients.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Engagement" hint="Leave as 'All engagements' unless this engagement pays differently.">
          <Select value={engagementId} disabled={!!rate || !clientId} onChange={(e) => setEngagementId(e.target.value)}>
            <option value="">All engagements</option>
            {engs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </Select>
        </Field>
        <Field label="Rate ($/hour)"><Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        <Checkbox label="Also re-price this person's unbilled entries in open months" checked={applyOpen} onChange={setApplyOpen} />
        <p className="text-xs text-stone-500">Otherwise the new rate applies to entries saved from now on. Past entries keep the rate they were saved with.</p>
        <div className="flex justify-between gap-2 pt-2">
          {rate ? <Button variant="danger" onClick={() => confirm('Remove this pay rate?') && run(async () => { await api.del(`/pay-rates/${rate.id}`); onDone(); }, 'Pay rate removed')}>Remove</Button> : <span />}
          <span className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!clientId || !value} busy={busy} onClick={save}>Save</Button>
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
