/** Admin: people, their roles, pay and bill rates (each with a start date), reminder settings, and date unlocks. */
import { useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, User } from '../../types';
import { Badge, Button, Card, Checkbox, Empty, Field, Input, Modal, Select, Spinner, Table, Textarea, useAction, useLoad } from '../../components/ui';
import { money, niceDate, centsToInput } from '../../format';
import { DayPicker, WEEKDAYS } from './Settings';

type RateKind = 'pay' | 'bill';
interface PayRate { id: number; user_id: number; user_name: string; client_id: number; client_name: string; engagement_id: number | null; engagement_name: string | null; rate_cents: number; effective_from: string }
interface DefaultRate { id: number; user_id: number; effective_from: string; rate_cents: number }
interface Role { id: number; name: string; active: number }
interface RoleRate { id: number; role_id: number; kind: RateKind; client_id: number | null; client_name: string | null; rate_cents: number; effective_from: string }
interface UserRole { id: number; user_id: number; role_id: number | null; role_name: string | null; effective_from: string }
interface RolesData { roles: Role[]; rates: RoleRate[]; assignments: UserRole[] }
interface Unlock { id: number; user_name: string; work_date: string; reason: string; expires_at: string; created_by_name: string }

/** "from Jan 1, 2027", or nothing for a rate that applies from the start. */
function fromLabel(d: string): string {
  if (!d) return '';
  return ` from ${new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;
}

/** The row in effect today: latest start date on or before today. */
function currentOf<T extends { effective_from: string }>(rows: T[], today: string): T | undefined {
  return rows.filter((r) => r.effective_from <= today).sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];
}

type RateTarget =
  | { mode: 'clients'; user: User; kind: RateKind; rate?: PayRate }
  | { mode: 'default'; user: User; row?: DefaultRate | 'base' };

export default function People() {
  const { me } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [users] = useLoad(() => api.get<User[]>('/users'), [refresh]);
  const [rates] = useLoad(() => api.get<PayRate[]>('/pay-rates'), [refresh]);
  const [billRates] = useLoad(() => api.get<PayRate[]>('/bill-rates'), [refresh]);
  const [defaults] = useLoad(() => api.get<DefaultRate[]>('/default-pay-rates'), [refresh]);
  const [roles] = useLoad(() => api.get<RolesData>('/roles'), [refresh]);
  const [unlocks] = useLoad(() => api.get<Unlock[]>('/unlocks'), [refresh]);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), []);
  const [editUser, setEditUser] = useState<Partial<User> | null>(null);
  const [rateFor, setRateFor] = useState<RateTarget | null>(null);
  const [roleFor, setRoleFor] = useState<User | null>(null);
  const [roleEdit, setRoleEdit] = useState<Partial<Role> | null>(null);
  const [roleRateFor, setRoleRateFor] = useState<{ role: Role; kind: RateKind; rate?: RoleRate } | null>(null);
  const [unlockFor, setUnlockFor] = useState<User | null>(null);
  const { run } = useAction();
  const reload = () => setRefresh((n) => n + 1);

  if (!users || !rates || !billRates || !defaults || !roles || !cat) return <Spinner />;
  const today = me.today;
  const visible = users.filter((u) => u.active || !u.email.endsWith('@minutedock-import.local'));
  return (
    <div className="space-y-5">
      <Card title="People" actions={<Button variant="primary" size="sm" onClick={() => setEditUser({ name: '', email: '', role: 'contractor', active: 1, reminders_enabled: 1 })}>Add person</Button>}>
        <p className="mb-3 text-sm text-stone-600">Email must match the person's Microsoft 365 sign-in. Turning someone off here, or in Microsoft 365, ends their access. Every rate can have a start date, so a contract change applies from that day on and earlier work keeps the old rate.</p>
        <Table>
          <thead><tr><th>Name</th><th>Access</th><th>Pay rates (cost)</th><th>Bill rates (client)</th><th /></tr></thead>
          <tbody>
            {visible.map((u) => {
              const mine = rates.filter((r) => r.user_id === u.id);
              const billed = billRates.filter((r) => r.user_id === u.id);
              const myDefaults = defaults.filter((d) => d.user_id === u.id);
              const myRoles = roles.assignments.filter((a) => a.user_id === u.id);
              const role = currentOf(myRoles, today);
              const nextRole = myRoles.find((a) => a.effective_from > today);
              const list = (rows: PayRate[], kind: RateKind) => <RateList rows={rows} today={today} onPick={(r) => setRateFor({ mode: 'clients', user: u, kind, rate: r })} />;
              const days = u.reminder_days ? (JSON.parse(u.reminder_days) as number[]).map((d) => WEEKDAYS.find(([n]) => n === d)?.[1]).join(' ') : null;
              return (
                <tr key={u.id} className="align-top">
                  <td>
                    <div className="font-medium">{u.name} {!u.active && <Badge>Off</Badge>} {!u.reminders_enabled && u.active ? <Badge>No reminders</Badge> : null}</div>
                    {u.bills_as && <div className="text-xs text-stone-500">Bills as {u.bills_as}</div>}
                    <div className="text-xs text-stone-500">{u.email}</div>
                    {u.id !== me.user.id && u.active ? <a className="text-xs text-brand-700 hover:underline" href={`#/track?as=${u.id}`} target="_blank" rel="noreferrer">View as {u.name.split(' ')[0]} ↗</a> : null}
                    {u.id !== me.user.id && u.active && u.reminders_enabled ? (
                      <button className="block text-xs text-brand-700 hover:underline" title="Emails them a sample reminder built from their own calendar and hours for the last 7 days" onClick={() => run(async () => {
                        await api.post(`/admin/test-reminder?user=${u.id}`, {});
                      }, `Sample reminder sent to ${u.email}`)}>Send sample reminder</button>
                    ) : null}
                    <button className="text-xs text-stone-600 hover:underline" onClick={() => setRoleFor(u)}>
                      {role?.role_name ? <>Role: <span className="font-medium">{role.role_name}</span></> : <span className="text-brand-700">+ Set role</span>}
                      {nextRole ? `, ${nextRole.role_name ?? 'no role'}${fromLabel(nextRole.effective_from)}` : ''}
                    </button>
                    {u.reminders_enabled && (u.reminder_time || days) ? <div className="text-xs text-stone-500">Reminder {u.reminder_time ?? 'at company time'}{days ? ` on ${days}` : ''}</div> : null}
                  </td>
                  <td>{u.role === 'admin' ? <Badge tone="teal">Admin</Badge> : 'Contractor'}</td>
                  <td className="text-sm">
                    {list(mine, 'pay')}
                    <DefaultPayLine rows={myDefaults} today={today} onPick={(d) => setRateFor({ mode: 'default', user: u, row: d })} />
                    {!mine.length && !myDefaults.length && (
                      <span className={role ? 'text-stone-500' : 'text-amber-700'}>{role ? `${role.role_name} rate card` : 'No pay rates'}</span>
                    )}
                    <button className="mt-1 block text-xs text-brand-700 hover:underline" onClick={() => setRateFor({ mode: 'clients', user: u, kind: 'pay' })}>+ Add pay rate</button>
                  </td>
                  <td className="text-sm">
                    {billed.length ? list(billed, 'bill') : <span className="text-stone-500">{role ? `${role.role_name} rate card, else client rate` : 'Client or engagement rate'}</span>}
                    <button className="mt-1 block text-xs text-brand-700 hover:underline" onClick={() => setRateFor({ mode: 'clients', user: u, kind: 'bill' })}>+ Add bill rate</button>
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

      <Card title="Roles" actions={<Button size="sm" onClick={() => setRoleEdit({ name: '' })}>Add role</Button>}>
        <p className="mb-3 text-sm text-stone-600">A role's rates apply to whoever holds it, unless the person has their own rate for that client. Give someone a role from their row above.</p>
        <Table>
          <thead><tr><th>Role</th><th>Pay rates (cost)</th><th>Bill rates (client)</th><th>People now</th><th /></tr></thead>
          <tbody>
            {roles.roles.map((r) => {
              const cell = (kind: RateKind) => (
                <td className="text-sm">
                  {roles.rates.filter((x) => x.role_id === r.id && x.kind === kind).map((x) => (
                    <div key={x.id} className={x.effective_from > today ? 'text-stone-500' : ''}>
                      <button className="text-left hover:underline" onClick={() => setRoleRateFor({ role: r, kind, rate: x })}>{x.client_name ?? 'Every client'}: <span className="tabular font-medium">{money(x.rate_cents)}/h</span>{fromLabel(x.effective_from)}</button>
                    </div>
                  ))}
                  {r.active ? <button className="mt-1 block text-xs text-brand-700 hover:underline" onClick={() => setRoleRateFor({ role: r, kind })}>+ Add {kind} rate</button> : null}
                </td>
              );
              const holders = users.filter((u) => currentOf(roles.assignments.filter((a) => a.user_id === u.id), today)?.role_id === r.id);
              return (
                <tr key={r.id} className="align-top">
                  <td className="font-medium">{r.name} {!r.active && <Badge>Off</Badge>}</td>
                  {cell('pay')}
                  {cell('bill')}
                  <td className="text-sm text-stone-600">{holders.map((u) => u.name).join(', ') || <span className="text-stone-400">Nobody</span>}</td>
                  <td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => setRoleEdit(r)}>Rename</Button>
                    <Button size="sm" variant="ghost" onClick={() => run(async () => { await api.patch(`/roles/${r.id}`, { active: !r.active }); reload(); }, r.active ? 'Role turned off' : 'Role turned on')}>{r.active ? 'Turn off' : 'Turn on'}</Button>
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
      {rateFor && <RateModal target={rateFor} defaults={defaults} catalog={cat} onClose={() => setRateFor(null)} onDone={() => { setRateFor(null); reload(); }} />}
      {roleFor && <UserRoleModal user={roleFor} roles={roles} today={today} onClose={() => setRoleFor(null)} onDone={() => { setRoleFor(null); reload(); }} />}
      {roleEdit && <RoleModal role={roleEdit} onClose={() => setRoleEdit(null)} onDone={() => { setRoleEdit(null); reload(); }} />}
      {roleRateFor && <RoleRateModal {...roleRateFor} catalog={cat} onClose={() => setRoleRateFor(null)} onDone={() => { setRoleRateFor(null); reload(); }} />}
      {unlockFor && <UnlockModal user={unlockFor} today={today} onClose={() => setUnlockFor(null)} onDone={() => { setUnlockFor(null); reload(); }} />}
    </div>
  );
}

/** The day before a date, for "was $X until ..." lines. */
function dayBefore(d: string): string {
  const t = new Date(d + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}

/**
 * One line per client (and engagement): the rate in effect today, the rate it replaced as
 * "was $X until ...", and any scheduled change. When many clients share the same rate they
 * fold into one line that can be opened.
 */
/** A person's all-clients pay rate: today's rate, the one before, any scheduled change; the rest behind a toggle. */
function DefaultPayLine<T extends { id: number; effective_from: string; rate_cents: number }>({ rows, today, onPick }: { rows: T[]; today: string; onPick: (r: T) => void }) {
  const [open, setOpen] = useState(false);
  if (!rows.length) return null;
  const sorted = [...rows].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  const past = sorted.filter((r) => r.effective_from <= today);
  const current = past[past.length - 1] ?? sorted[0];
  const prev = past.length > 1 ? past[past.length - 2] : undefined;
  const next = sorted.find((r) => r.effective_from > today && r !== current);
  const older = sorted.filter((r) => r !== current && r !== prev && r !== next);
  return (
    <div>
      <button className="text-left text-stone-600 hover:underline" onClick={() => onPick(current)}>Every other client: <span className="tabular font-medium">{money(current.rate_cents)}/h</span>{current.effective_from > today ? fromLabel(current.effective_from) : ''}</button>
      {prev && <span className="text-xs text-stone-500"> (was {money(prev.rate_cents)} until{fromLabel(dayBefore(current.effective_from)).replace(' from', '')})</span>}
      {next && <button className="block pl-3 text-left text-xs text-stone-500 hover:underline" onClick={() => onPick(next)}>then {money(next.rate_cents)}/h{fromLabel(next.effective_from)}</button>}
      {open && older.reverse().map((h) => (
        <button key={h.id} className="block pl-3 text-left text-xs text-stone-500 hover:underline" onClick={() => onPick(h)}>earlier {money(h.rate_cents)}/h{h.effective_from ? fromLabel(h.effective_from) : ' from the start'}</button>
      ))}
      {older.length > 0 && <button className="block pl-3 text-xs text-stone-500 hover:underline" onClick={() => setOpen(!open)}>{open ? 'Hide history' : `Show history (${older.length} earlier)`}</button>}
    </div>
  );
}

function RateList({ rows, today, onPick }: { rows: PayRate[]; today: string; onPick: (r: PayRate) => void }) {
  const [openRate, setOpenRate] = useState<number | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const groups = new Map<string, PayRate[]>();
  for (const r of rows) {
    const k = `${r.client_id}|${r.engagement_id ?? ''}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const lines = [...groups.values()].map((g) => {
    const sorted = [...g].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
    const past = sorted.filter((r) => r.effective_from <= today);
    const current = past[past.length - 1] ?? sorted[0];
    const prev = past.length > 1 ? past[past.length - 2] : undefined;
    const next = sorted.find((r) => r.effective_from > today && r !== current);
    return { current, prev, next, history: sorted.filter((r) => r !== current) };
  });
  // Fold clients that share the same current rate and have no changes to show.
  const plain = lines.filter((l) => !l.prev && !l.next && !l.current.engagement_id);
  const byRate = new Map<number, typeof lines>();
  for (const l of plain) byRate.set(l.current.rate_cents, [...(byRate.get(l.current.rate_cents) ?? []), l]);
  const folded = new Set([...byRate.values()].filter((ls) => ls.length > 3).flat());
  const label = (r: PayRate) => `${r.client_name}${r.engagement_name ? ` / ${r.engagement_name}` : ''}`;
  const hasHistory = lines.some((l) => l.history.some((h) => h !== l.prev && h !== l.next));
  return (
    <>
      {[...byRate.entries()].filter(([, ls]) => ls.length > 3).map(([cents, ls]) => (
        <div key={`fold-${cents}`}>
          <button className="text-left hover:underline" onClick={() => setOpenRate(openRate === cents ? null : cents)}>
            <span className="tabular font-medium">{money(cents)}/h</span> at {ls.length} clients {openRate === cents ? '▾' : '▸'}
          </button>
          {openRate === cents && (
            <div className="ml-3 border-l border-stone-200 pl-2">
              {ls.map((l) => <div key={l.current.id}><button className="text-left text-stone-600 hover:underline" onClick={() => onPick(l.current)}>{label(l.current)}</button></div>)}
            </div>
          )}
        </div>
      ))}
      {lines.filter((l) => !folded.has(l)).map((l) => (
        <div key={l.current.id}>
          <button className="text-left hover:underline" onClick={() => onPick(l.current)}>
            {label(l.current)}: <span className="tabular font-medium">{money(l.current.rate_cents)}/h</span>{l.current.effective_from > today ? fromLabel(l.current.effective_from) : ''}
          </button>
          {l.prev && <span className="text-xs text-stone-500"> (was {money(l.prev.rate_cents)} until{fromLabel(dayBefore(l.current.effective_from)).replace(' from', '')})</span>}
          {l.next && <button className="block pl-3 text-left text-xs text-stone-500 hover:underline" onClick={() => onPick(l.next!)}>then {money(l.next.rate_cents)}/h{fromLabel(l.next.effective_from)}</button>}
          {showHistory && l.history.filter((h) => h !== l.prev && h !== l.next).map((h) => (
            <button key={h.id} className="block pl-3 text-left text-xs text-stone-500 hover:underline" onClick={() => onPick(h)}>earlier {money(h.rate_cents)}/h{h.effective_from ? fromLabel(h.effective_from) : ' from the start'}</button>
          ))}
        </div>
      ))}
      {hasHistory && (
        <button className="block text-xs text-stone-500 hover:underline" onClick={() => setShowHistory(!showHistory)}>{showHistory ? 'Hide rate history' : 'Show rate history'}</button>
      )}
    </>
  );
}

function UserModal({ user, selfId, onClose, onDone }: { user: Partial<User>; selfId: number; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(user.name ?? '');
  const [email, setEmail] = useState(user.email ?? '');
  const [role, setRole] = useState(user.role ?? 'contractor');
  const [active, setActive] = useState(user.active !== 0);
  const [reminders, setReminders] = useState(user.reminders_enabled !== 0);
  const [defaultPay, setDefaultPay] = useState(centsToInput(user.default_pay_rate_cents));
  const [billsAs, setBillsAs] = useState(user.bills_as ?? '');
  const [ownSchedule, setOwnSchedule] = useState(!!(user.reminder_time || user.reminder_days));
  const [remTime, setRemTime] = useState(user.reminder_time ?? '16:30');
  const [remDays, setRemDays] = useState<number[]>(user.reminder_days ? JSON.parse(user.reminder_days) : [1, 2, 3, 4, 5]);
  const { busy, run } = useAction();
  const save = () => run(async () => {
    const body = {
      name, email, role, active, reminders_enabled: reminders, bills_as: billsAs,
      ...(user.id ? {} : { default_pay_rate: defaultPay || null }),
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
        <Field label="Bills as" hint="The name on their bills, e.g. Kuleana Consulting, LLC for Emily. Blank = their own name.">
          <Input value={billsAs} placeholder={name} onChange={(e) => setBillsAs(e.target.value)} />
        </Field>
        <Field label="Access" hint="Admins see every rate, everyone's time, and month end.">
          <Select value={role} disabled={user.id === selfId} onChange={(e) => setRole(e.target.value as 'admin' | 'contractor')}>
            <option value="contractor">Contractor</option>
            <option value="admin">Admin</option>
          </Select>
        </Field>
        {user.id ? (
          <p className="text-xs text-stone-500">Pay rates are changed on the People list with <b>+ Add pay rate</b>, each from a start date, so earlier pay stays as it was.</p>
        ) : (
          <Field label="Starting pay rate ($/hour)" hint="Cost for any client without its own pay rate. Blank = none. Later raises: + Add pay rate > Every client, from a date.">
            <Input inputMode="decimal" value={defaultPay} onChange={(e) => setDefaultPay(e.target.value)} />
          </Field>
        )}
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

/** Checkbox list of active clients with a filter, Select all and Clear. */
function ClientPicker({ catalog, selected, onChange }: { catalog: Catalog; selected: Set<number>; onChange: (next: Set<number>) => void }) {
  const [filter, setFilter] = useState('');
  const clients = catalog.clients.filter((c) => c.active);
  const shown = clients.filter((c) => c.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const toggle = (id: number, on: boolean) => { const next = new Set(selected); if (on) next.add(id); else next.delete(id); onChange(next); };
  return (
    <Field label={`Clients (${selected.size} selected)`}>
      <div className="mb-2 flex items-center gap-2">
        <Input className="min-w-0 flex-1 py-1" placeholder="Filter clients" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Button size="sm" onClick={() => onChange(new Set([...selected, ...shown.map((c) => c.id)]))}><span className="whitespace-nowrap">Select all{filter ? ' shown' : ''}</span></Button>
        <Button size="sm" variant="ghost" onClick={() => onChange(new Set())}>Clear</Button>
      </div>
      <div className="max-h-56 space-y-1 overflow-y-auto rounded border border-stone-200 p-2">
        {shown.map((c) => <div key={c.id} className="block"><Checkbox label={c.name} checked={selected.has(c.id)} onChange={(on) => toggle(c.id, on)} /></div>)}
        {!shown.length && <p className="text-sm text-stone-400">No clients match.</p>}
      </div>
    </Field>
  );
}

/** Start date field shared by every rate dialog. Blank = from the start. */
function StartDate({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Starting" hint="Leave blank if it has always applied. For a contract change, pick the day the new rate begins: work before that day keeps the old rate.">
      <div className="flex items-center gap-2">
        <Input type="date" className="max-w-xs" value={value} onChange={(e) => onChange(e.target.value)} />
        {value && <Button size="sm" variant="ghost" onClick={() => onChange('')}>From the start</Button>}
      </div>
    </Field>
  );
}

function RepriceBox({ kind, who, from, checked, onChange }: { kind: RateKind | 'both'; who: string; from: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div>
      <Checkbox label={`Update ${who} existing entries ${from ? `dated${fromLabel(from)}` : 'from the start'}`} checked={checked} onChange={onChange} />
      <p className="pl-6 text-xs text-stone-500">
        {kind === 'bill'
          ? 'Only unbilled entries in open months change. Otherwise the rate applies to entries saved from now on.'
          : kind === 'pay'
            ? "Pay figures change in every month, closed ones too, so reports show the right cost. Client invoices aren't touched."
            : "Pay changes in every month; bill rates only on unbilled entries in open months."}
      </p>
    </div>
  );
}

function RateModal({ target, defaults, catalog, onClose, onDone }: { target: RateTarget; defaults: DefaultRate[]; catalog: Catalog; onClose: () => void; onDone: () => void }) {
  const { user } = target;
  const kind: RateKind = target.mode === 'default' ? 'pay' : target.kind;
  const rate = target.mode === 'clients' ? target.rate : undefined;
  const defRow = target.mode === 'default' ? target.row : undefined;
  const editing = !!rate || !!defRow;
  const label = kind === 'pay' ? 'Pay rate' : 'Bill rate';
  const path = kind === 'pay' ? '/pay-rates' : '/bill-rates';
  const first = user.name.split(' ')[0];
  const [mode, setMode] = useState<'clients' | 'default'>(target.mode);
  const [selected, setSelected] = useState<Set<number>>(() => new Set(rate ? [rate.client_id] : []));
  const [engagementId, setEngagementId] = useState(rate?.engagement_id ? String(rate.engagement_id) : '');
  const initialCents = rate?.rate_cents ?? (defRow === 'base' ? user.default_pay_rate_cents : defRow?.rate_cents) ?? null;
  const [value, setValue] = useState(initialCents !== null && initialCents !== undefined ? (initialCents / 100).toFixed(2) : '');
  const [from, setFrom] = useState(rate?.effective_from ?? (defRow && defRow !== 'base' ? defRow.effective_from : ''));
  const [reprice, setReprice] = useState(false);
  const { busy, run } = useAction();
  const ids = [...selected];
  const single = ids.length === 1 ? ids[0] : null;
  const engs = single ? catalog.engagements.filter((e) => e.client_id === single) : [];
  const myDefaults = defaults.filter((d) => d.user_id === user.id);
  const isDefault = mode === 'default';

  const save = () => run(async () => {
    if (isDefault) {
      await api.put('/default-pay-rates', { user_id: user.id, id: defRow && defRow !== 'base' ? defRow.id : undefined, rate: value, effective_from: from, apply_to_entries: reprice });
    } else {
      await api.put(path, { id: rate?.id, user_id: user.id, client_ids: ids, engagement_id: single ? engagementId || null : null, rate: value, effective_from: from, apply_to_entries: reprice });
    }
    onDone();
  }, isDefault ? 'Default pay rate saved' : ids.length > 1 ? `${label} saved for ${ids.length} clients` : `${label} saved`);

  const remove = () => {
    if (!confirm(`Remove this ${label.toLowerCase()}?`)) return;
    run(async () => {
      if (defRow === 'base') await api.patch(`/users/${user.id}`, { default_pay_rate: null });
      else if (defRow) await api.del(`/default-pay-rates/${defRow.id}`);
      else if (rate) await api.del(`${path}/${rate.id}`);
      onDone();
    }, `${label} removed`);
  };

  return (
    <Modal open title={`${label} for ${user.name}`} onClose={onClose}>
      {kind === 'bill' && <p className="mb-3 text-sm text-stone-600">What the client is billed per hour when {first} does the work, as in MinuteDock. It wins over role, client, engagement and work type rates.</p>}
      {kind === 'pay' && !editing && (
        <p className="mb-3 rounded bg-brand-50 px-3 py-2 text-sm text-brand-800">
          {user.default_pay_rate_cents || myDefaults.length
            ? <>{first} has a default pay rate{user.default_pay_rate_cents ? <> of <b>{money(user.default_pay_rate_cents)}/h</b></> : null} that already covers every client. Add a client rate only where it differs, or change the default from a date with <b>Every client</b> below.</>
            : <>Same rate for every client? Choose <b>Every client</b> below. Client rates override it.</>}
        </p>
      )}
      <div className="space-y-3">
        {kind === 'pay' && !editing && (
          <Field label="Applies to">
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'clients' | 'default')}>
              <option value="clients">Chosen clients</option>
              <option value="default">Every client ({first}'s default pay rate)</option>
            </Select>
          </Field>
        )}
        {isDefault ? (
          editing && <Field label="Applies to"><Input value={`Every client (${first}'s default pay rate)`} disabled /></Field>
        ) : rate ? (
          <Field label="Client"><Input value={`${rate.client_name}${rate.engagement_name ? ` / ${rate.engagement_name}` : ''}`} disabled /></Field>
        ) : (
          <>
            <ClientPicker catalog={catalog} selected={selected} onChange={(next) => { setSelected(next); setEngagementId(''); }} />
            <Field label="Engagement" hint={single ? "Leave as 'All engagements' unless this engagement differs." : 'Pick a single client to set a rate for one engagement.'}>
              <Select value={engagementId} disabled={!single} onChange={(e) => setEngagementId(e.target.value)}>
                <option value="">All engagements</option>
                {engs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </Select>
            </Field>
          </>
        )}
        <Field label="Rate ($/hour)"><Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        {defRow === 'base' ? <p className="text-xs text-stone-500">This is the default from the start. To change it from a date, add a new pay rate with Every client.</p> : <StartDate value={from} onChange={setFrom} />}
        <RepriceBox kind={kind} who={`${first}'s`} from={from} checked={reprice} onChange={setReprice} />
        <div className="flex justify-between gap-2 pt-2">
          {editing ? <Button variant="danger" onClick={remove}>Remove</Button> : <span />}
          <span className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={(!isDefault && !ids.length) || !value} busy={busy} onClick={save}>{!isDefault && !rate && ids.length > 1 ? `Save for ${ids.length} clients` : 'Save'}</Button>
          </span>
        </div>
      </div>
    </Modal>
  );
}

function UserRoleModal({ user, roles, today, onClose, onDone }: { user: User; roles: RolesData; today: string; onClose: () => void; onDone: () => void }) {
  const first = user.name.split(' ')[0];
  const history = roles.assignments.filter((a) => a.user_id === user.id);
  const current = currentOf(history, today);
  const [roleId, setRoleId] = useState(current?.role_id ? String(current.role_id) : '');
  const [from, setFrom] = useState(history.length ? today : '');
  const [reprice, setReprice] = useState(false);
  const { busy, run } = useAction();
  return (
    <Modal open title={`Role for ${user.name}`} onClose={onClose}>
      <div className="space-y-3">
        {history.length > 0 && (
          <div className="rounded border border-stone-200 p-2 text-sm">
            {history.map((a) => (
              <div key={a.id} className="flex items-center justify-between">
                <span>{a.role_name ?? 'No role'}{a.effective_from ? fromLabel(a.effective_from) : ' from the start'}{a === current ? ' (now)' : ''}</span>
                <Button size="sm" variant="ghost" onClick={() => run(async () => { await api.del(`/user-roles/${a.id}`); onDone(); }, 'Role change removed')}>Remove</Button>
              </div>
            ))}
          </div>
        )}
        <Field label="Role">
          <Select value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            <option value="">No role</option>
            {roles.roles.filter((r) => r.active || String(r.id) === roleId).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        </Field>
        <StartDate value={from} onChange={setFrom} />
        <RepriceBox kind="both" who={`${first}'s`} from={from} checked={reprice} onChange={setReprice} />
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => run(async () => { await api.put('/user-roles', { user_id: user.id, role_id: roleId || null, effective_from: from, apply_to_entries: reprice }); onDone(); }, 'Role saved')}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function RoleModal({ role, onClose, onDone }: { role: Partial<Role>; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(role.name ?? '');
  const { busy, run } = useAction();
  const save = () => run(async () => {
    if (role.id) await api.patch(`/roles/${role.id}`, { name }); else await api.post('/roles', { name });
    onDone();
  }, 'Role saved');
  return (
    <Modal open title={role.id ? `Rename ${role.name}` : 'Add role'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Name"><Input value={name} placeholder="e.g. Principal" onChange={(e) => setName(e.target.value)} /></Field>
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!name.trim()} busy={busy} onClick={save}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function RoleRateModal({ role, kind, rate, catalog, onClose, onDone }: { role: Role; kind: RateKind; rate?: RoleRate; catalog: Catalog; onClose: () => void; onDone: () => void }) {
  const label = kind === 'pay' ? 'Pay rate' : 'Bill rate';
  const [every, setEvery] = useState(rate ? rate.client_id === null : true);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [value, setValue] = useState(rate ? (rate.rate_cents / 100).toFixed(2) : '');
  const [from, setFrom] = useState(rate?.effective_from ?? '');
  const [reprice, setReprice] = useState(false);
  const { busy, run } = useAction();
  const save = () => run(async () => {
    await api.put('/role-rates', { id: rate?.id, role_id: role.id, kind, client_ids: every ? [] : [...selected], rate: value, effective_from: from, apply_to_entries: reprice });
    onDone();
  }, `${label} saved`);
  return (
    <Modal open title={`${label} for ${role.name}`} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-stone-600">
          {kind === 'pay' ? 'What anyone in this role is paid per hour' : 'What the client is billed per hour for anyone in this role'}, unless the person has their own rate for that client.
        </p>
        {rate ? (
          <Field label="Applies to"><Input value={rate.client_name ?? 'Every client'} disabled /></Field>
        ) : (
          <>
            <Checkbox label="Every client" checked={every} onChange={setEvery} />
            {!every && <ClientPicker catalog={catalog} selected={selected} onChange={setSelected} />}
          </>
        )}
        <Field label="Rate ($/hour)"><Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        <StartDate value={from} onChange={setFrom} />
        <RepriceBox kind={kind} who={`${role.name}s'`} from={from} checked={reprice} onChange={setReprice} />
        <div className="flex justify-between gap-2 pt-2">
          {rate ? <Button variant="danger" onClick={() => confirm(`Remove this ${label.toLowerCase()}?`) && run(async () => { await api.del(`/role-rates/${rate.id}`); onDone(); }, `${label} removed`)}>Remove</Button> : <span />}
          <span className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!value || (!every && !selected.size && !rate)} busy={busy} onClick={save}>Save</Button>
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
