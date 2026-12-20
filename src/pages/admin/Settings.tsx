/** Admin: entry rules, reminders, alerts, mileage, QuickBooks connection, audit log. */
import { Fragment, useEffect, useState } from 'react';
import { api } from '../../api';
import { money } from '../../format';
import { Badge, Button, Card, Checkbox, ErrorNote, Field, Input, Select, Spinner, Table, Textarea, useAction, useLoad } from '../../components/ui';

interface SettingsData {
  timezone: string; entry_window_days: number; late_after_days: number; reminder_time: string; reminders_enabled: boolean; reminders_paused_until: string;
  long_timer_hours: number; alert_thresholds: number[]; alert_recipients: string[]; pace_alerts_enabled: boolean;
  auto_close_months: boolean; mileage_rate_cents: number; owner_time_counts_as_cost: boolean;
  qbo_default_item_id: string | null; qbo_default_item_name: string | null; qbo_expense_item_id: string | null; qbo_expense_item_name: string | null;
  qbo_fixed_fee_item_id: string | null; qbo_fixed_fee_item_name: string | null; invoice_customer_memo: string;
  reminder_days: number[]; reminder_subject: string; reminder_body: string;
}

export const WEEKDAYS: [number, string][] = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];

/** Toggle buttons for ISO weekdays (1 = Monday). */
export function DayPicker({ value, onChange }: { value: number[]; onChange: (days: number[]) => void }) {
  return (
    <div className="inline-flex flex-wrap gap-1">
      {WEEKDAYS.map(([d, label]) => {
        const on = value.includes(d);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== d) : [...value, d].sort())}
            className={on ? 'rounded-md border border-brand-700 bg-brand-700 px-2.5 py-1.5 text-sm text-white' : 'rounded-md border border-stone-300 px-2.5 py-1.5 text-sm text-stone-600 hover:bg-stone-50'}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
interface Resp {
  settings: SettingsData; email_configured: boolean; mail_from: string;
  qbo: { configured: boolean; environment: string; connected: boolean; company_name: string | null; connected_at: string | null; refresh_expires_at: string | null };
}

const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];

export default function Settings() {
  const [refresh, setRefresh] = useState(0);
  const [data, error] = useLoad(() => api.get<Resp>('/settings'), [refresh]);
  const [items] = useLoad(() => (data?.qbo.connected ? api.get<{ id: string; name: string }[]>('/qbo/items').catch(() => []) : Promise.resolve([])), [data?.qbo.connected]);
  const [s, setS] = useState<SettingsData | null>(null);
  const [recipients, setRecipients] = useState('');
  const [thresholds, setThresholds] = useState('');
  const { busy, run } = useAction();
  const [testInv, setTestInv] = useState<{ doc_number: string; total: number; attached: boolean; next_number: number } | null>(null);

  useEffect(() => {
    if (!data) return;
    setS(data.settings);
    setRecipients(data.settings.alert_recipients.join(', '));
    setThresholds(data.settings.alert_thresholds.join(', '));
  }, [data]);

  if (error) return <ErrorNote error={error} />;
  if (!data || !s) return <Spinner />;
  const set = (p: Partial<SettingsData>) => setS({ ...s, ...p });
  const save = () => run(async () => {
    await api.patch('/settings', { ...s, alert_recipients: recipients, alert_thresholds: thresholds });
    setRefresh((n) => n + 1);
  }, 'Settings saved');
  const pickItem = (kind: 'default' | 'expense' | 'fixed', id: string) => {
    const name = items?.find((i) => i.id === id)?.name ?? null;
    if (kind === 'default') set({ qbo_default_item_id: id || null, qbo_default_item_name: name });
    else if (kind === 'fixed') set({ qbo_fixed_fee_item_id: id || null, qbo_fixed_fee_item_name: name });
    else set({ qbo_expense_item_id: id || null, qbo_expense_item_name: name });
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Entering time">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Company time zone">
              <Select value={s.timezone} onChange={(e) => set({ timezone: e.target.value })}>{ZONES.map((z) => <option key={z}>{z}</option>)}</Select>
            </Field>
            <Field label="Entry window (days back)" hint="Older dates need an admin unlock"><Input type="number" min="0" value={s.entry_window_days} onChange={(e) => set({ entry_window_days: Number(e.target.value) })} /></Field>
            <Field label="Late after (days)" hint="Flags entries saved this long after the work date"><Input type="number" min="0" value={s.late_after_days} onChange={(e) => set({ late_after_days: Number(e.target.value) })} /></Field>
            <Field label="Long timer (hours)"><Input type="number" min="1" value={s.long_timer_hours} onChange={(e) => set({ long_timer_hours: Number(e.target.value) })} /></Field>
            <Field label="Mileage rate (cents/mile)" hint="IRS 2026 business rate is 72.5"><Input inputMode="decimal" value={s.mileage_rate_cents} onChange={(e) => set({ mileage_rate_cents: Number(e.target.value) })} /></Field>
          </div>
          <div className="mt-3"><Checkbox label="Close each month automatically at midnight on the last day" checked={s.auto_close_months} onChange={(v) => set({ auto_close_months: v })} /></div>
        </Card>
        <Card title="Emails">
          <p className="mb-3 text-sm">
            {data.email_configured ? <><Badge tone="green">Connected</Badge> Sending from {data.mail_from}</> : <><Badge tone="amber">Not set up</Badge> Emails are logged but not sent until the Microsoft Graph secrets and MAIL_FROM are set.</>}
          </p>
          <div className="space-y-3">
            <Checkbox label="Reminder email when someone had Outlook meetings last week but logged fewer hours (no meetings, no email)" checked={s.reminders_enabled} onChange={(v) => set({ reminders_enabled: v })} />
            {s.reminders_enabled && (
              <div className="space-y-3 rounded-md border border-stone-200 p-3">
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Send at"><Input type="time" value={s.reminder_time} onChange={(e) => set({ reminder_time: e.target.value })} /></Field>
                  <Field label="Paused until" hint="No reminders before this date. Blank = not paused."><Input type="date" value={s.reminders_paused_until} onChange={(e) => set({ reminders_paused_until: e.target.value })} /></Field>
                  <div>
                    <span className="mb-1 block text-xs font-medium uppercase tracking-wide text-stone-500">On</span>
                    <DayPicker value={s.reminder_days} onChange={(d) => set({ reminder_days: d })} />
                  </div>
                </div>
                <Field label="Subject"><Input value={s.reminder_subject} onChange={(e) => set({ reminder_subject: e.target.value })} /></Field>
                <Field label="Message" hint="{first_name}, {week}, {meetings}, {meeting_hours}, {logged_hours} and {window_days} are filled in. A blank line starts a new paragraph. Each person can have their own time and days, or none, under People.">
                  <Textarea rows={5} value={s.reminder_body} onChange={(e) => set({ reminder_body: e.target.value })} />
                </Field>
                <div className="flex items-center gap-3">
                  <Button size="sm" onClick={() => run(async () => {
                    const r = await api.post<{ to: string; meetings: number; meeting_hours: string; logged_hours: string }>('/admin/test-reminder');
                    alert(`Test reminder sent to ${r.to}. Your last 7 days: ${r.meetings} meetings (${r.meeting_hours} h), ${r.logged_hours} h logged.`);
                  })}>Send a test to me</Button>
                  <span className="text-xs text-stone-500">Uses the saved wording and your own calendar. Save first if you changed it.</span>
                </div>
              </div>
            )}
            <Field label="Alert recipients" hint="Margin, pace and month-close emails. Blank = every admin."><Input value={recipients} placeholder="marc@…, erin@…" onChange={(e) => setRecipients(e.target.value)} /></Field>
            <Field label="Alert thresholds (% of ceiling or budget)"><Input value={thresholds} onChange={(e) => setThresholds(e.target.value)} /></Field>
            <Checkbox label="Pace alert when the month is projected to pass the ceiling" checked={s.pace_alerts_enabled} onChange={(v) => set({ pace_alerts_enabled: v })} />
            <Checkbox label="Admins' own time counts as cost on fixed-fee work" checked={s.owner_time_counts_as_cost} onChange={(v) => set({ owner_time_counts_as_cost: v })} />
          </div>
        </Card>
      </div>

      <Card title="QuickBooks Online">
        {!data.qbo.configured ? (
          <p className="text-sm text-stone-600">Set the QBO_CLIENT_ID and QBO_CLIENT_SECRET secrets (see the README), then come back here to connect.</p>
        ) : data.qbo.connected ? (
          <div className="space-y-3 text-sm">
            <p><Badge tone="green">Connected</Badge> {data.qbo.company_name} ({data.qbo.environment}). Reconnect before {data.qbo.refresh_expires_at?.slice(0, 10)}.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Item for hours" hint="MinuteDock used “Hours”. A work type can have its own item.">
                <Select value={s.qbo_default_item_id ?? ''} onChange={(e) => pickItem('default', e.target.value)}>
                  <option value="">Choose…</option>
                  {items?.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
                </Select>
              </Field>
              <Field label="Item for retainers" hint="MinuteDock used “On Retainer”.">
                <Select value={s.qbo_fixed_fee_item_id ?? ''} onChange={(e) => pickItem('fixed', e.target.value)}>
                  <option value="">Same as hours</option>
                  {items?.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
                </Select>
              </Field>
              <Field label="Item for rebilled expenses">
                <Select value={s.qbo_expense_item_id ?? ''} onChange={(e) => pickItem('expense', e.target.value)}>
                  <option value="">Same as default</option>
                  {items?.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
                </Select>
              </Field>
            </div>
            <Field label="Default message on invoices" help="QuickBooks' 'Message on invoice' box, printed under the lines where the client reads it, e.g. Thank you for your business." hint="Printed on every invoice. Erin can change it per invoice during month-end review.">
              <Textarea rows={2} value={s.invoice_customer_memo} onChange={(e) => set({ invoice_customer_memo: e.target.value })} />
            </Field>
            {testInv && (
              <p className="rounded-md bg-green-50 p-2 text-sm text-green-900">
                Test invoice {testInv.doc_number} for {money(Math.round(testInv.total * 100))} is in QuickBooks under the customer "Timekeeper Test"{testInv.attached ? ', with a test receipt attached' : ' (the test receipt did not attach)'}.
                Real invoices will start at #{testInv.next_number}. Look it over in QuickBooks, then delete it there.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" busy={busy} disabled={!s.qbo_default_item_id} title="Creates one $1.00 invoice numbered TK-TEST for a customer named Timekeeper Test, with a test receipt attached" onClick={() => run(async () => {
                setTestInv(await api.post<{ doc_number: string; total: number; attached: boolean; next_number: number }>('/qbo/test-invoice', {}));
              }, 'Test invoice created')}>Send a test invoice</Button>
              <a href="/api/qbo/connect"><Button size="sm">Reconnect</Button></a>
              <Button size="sm" variant="danger" onClick={() => confirm('Disconnect QuickBooks?') && run(async () => { await api.del('/qbo/connection'); setRefresh((n) => n + 1); }, 'Disconnected')}>Disconnect</Button>
            </div>
          </div>
        ) : (
          <a href="/api/qbo/connect"><Button variant="primary">Connect QuickBooks</Button></a>
        )}
      </Card>

      <div className="sticky bottom-4 flex justify-end gap-2">
        <Button onClick={() => run(() => api.post('/admin/run-jobs'), 'Scheduled jobs ran')}>Run reminders and alerts now</Button>
        <Button variant="primary" size="lg" busy={busy} onClick={save}>Save settings</Button>
      </div>

      <AuditLog />
    </div>
  );
}

interface AuditRow { id: number; at: string; user_name: string | null; action: string; entity: string; entity_id: string | null; reason: string | null; before_json: string | null; after_json: string | null }

function AuditLog() {
  const [entity, setEntity] = useState('');
  const [data] = useLoad(() => api.get<AuditRow[]>(`/audit${entity ? `?entity=${entity}` : ''}`), [entity]);
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Card
      title="Audit log (latest 200)"
      actions={
        <Select className="w-48 py-1" value={entity} onChange={(e) => setEntity(e.target.value)}>
          <option value="">Everything</option>
          {['time_entry', 'expense', 'period', 'pay_rate', 'client', 'engagement', 'user', 'settings', 'invoice', 'unlock', 'minutedock'].map((e) => <option key={e}>{e}</option>)}
        </Select>
      }
    >
      {!data ? <Spinner /> : (
        <Table>
          <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>Reason</th><th /></tr></thead>
          <tbody>
            {data.map((a) => (
              <Fragment key={a.id}>
                <tr>
                  <td className="whitespace-nowrap text-xs">{new Date(a.at).toLocaleString()}</td>
                  <td>{a.user_name ?? 'System'}</td>
                  <td>{a.action}</td>
                  <td className="text-xs">{a.entity}{a.entity_id ? ` #${a.entity_id}` : ''}</td>
                  <td className="text-xs">{a.reason}</td>
                  <td><Button size="sm" variant="ghost" onClick={() => setOpen(open === a.id ? null : a.id)}>{open === a.id ? 'Hide' : 'Details'}</Button></td>
                </tr>
                {open === a.id && (
                  <tr>
                    <td colSpan={6}>
                      <div className="grid gap-2 md:grid-cols-2">
                        <pre className="overflow-auto rounded bg-stone-50 p-2 text-xs">Before: {a.before_json ? JSON.stringify(JSON.parse(a.before_json), null, 1) : '—'}</pre>
                        <pre className="overflow-auto rounded bg-stone-50 p-2 text-xs">After: {a.after_json ? JSON.stringify(JSON.parse(a.after_json), null, 1) : '—'}</pre>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
