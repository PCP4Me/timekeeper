/**
 * Cascading Client > Engagement > Work Type > Task picker.
 * The task box also searches every task on the engagement, and picking one fills in its work type.
 */
import { useMemo } from 'react';
import { useApp } from '../state';
import { Field } from './ui';
import { SearchSelect } from './SearchSelect';

export interface Pick {
  client_id: number | null;
  engagement_id: number | null;
  work_type_id: number | null;
  task_id: number | null;
}

export const emptyPick: Pick = { client_id: null, engagement_id: null, work_type_id: null, task_id: null };

type CatalogLike = ReturnType<typeof useApp>['catalog'];

/**
 * Fill the obvious blanks (Marc, 2026-12-18): a client with exactly one active engagement gets
 * it; the work type starts as Client Delivery; an Outlook meeting starts as the Meeting(s) task.
 * Internal clients get their own defaults (below).
 * Anything already chosen (or remembered for that meeting) is left alone.
 */
export function withDefaults(p: Pick, catalog: CatalogLike, meeting = false): Pick {
  const next = { ...p };
  if (next.client_id && !next.engagement_id) {
    const engs = catalog.engagements.filter((e) => e.active && e.client_id === next.client_id);
    if (engs.length === 1) next.engagement_id = engs[0].id;
  }
  if (!next.engagement_id) return next;
  const listed = catalog.engagement_work_types.filter((x) => x.engagement_id === next.engagement_id).map((x) => x.work_type_id);
  const allowed = (id: number) => !listed.length || listed.includes(id);
  // Internal clients (Sevenya, marked non-billable): New Business is Business Development,
  // everything else is Internal / Non-billable, and the task starts as Non-billable (Marc, 2026-12-20).
  const client = catalog.clients.find((c) => c.id === next.client_id);
  const internal = !!client && Number(client.billable ?? 1) === 0;
  const byName = (name: string) => catalog.work_types.find((w) => w.active && w.name.toLowerCase() === name && allowed(w.id));
  if (!next.work_type_id) {
    const eng = catalog.engagements.find((e) => e.id === next.engagement_id);
    const wt = internal
      ? (/new business/i.test(eng?.name ?? '') ? byName('business development') : undefined) ?? byName('internal / non-billable')
      : byName('client delivery');
    if (wt) next.work_type_id = wt.id;
  }
  if (internal && next.work_type_id && !next.task_id) {
    const nb = catalog.tasks.find((t) => t.active && t.work_type_id === next.work_type_id && t.name.toLowerCase() === 'non-billable');
    if (nb) next.task_id = nb.id;
  }
  if (meeting && next.work_type_id && !next.task_id) {
    const m = catalog.tasks.find((t) => t.active && t.work_type_id === next.work_type_id && t.name.toLowerCase().startsWith('meeting'));
    if (m) next.task_id = m.id;
  }
  return next;
}

export function EntryPicker({ value, onChange, disabled, compact, meeting }: { value: Pick; onChange: (p: Pick) => void; disabled?: boolean; compact?: boolean; meeting?: boolean }) {
  const { catalog } = useApp();

  const clients = useMemo(() => catalog.clients.filter((c) => c.active).sort((a, b) => Number(a.billable ?? 1) - Number(b.billable ?? 1)).map((c) => ({ value: c.id, label: c.name })), [catalog]);

  const engagements = useMemo(
    () =>
      catalog.engagements
        .filter((e) => e.active && e.client_id === value.client_id)
        .map((e) => ({ value: e.id, label: e.name, hint: e.po_code ?? (e.billing_model === 'fixed_fee' ? 'Fixed fee' : undefined) })),
    [catalog, value.client_id],
  );

  // Work types offered on this engagement (all active ones if the engagement has no list).
  const allowedWorkTypes = useMemo(() => {
    if (!value.engagement_id) return new Set<number>();
    const listed = catalog.engagement_work_types.filter((x) => x.engagement_id === value.engagement_id).map((x) => x.work_type_id);
    return new Set(listed.length ? listed : catalog.work_types.map((w) => w.id));
  }, [catalog, value.engagement_id]);

  const workTypes = useMemo(
    () => catalog.work_types.filter((w) => w.active && allowedWorkTypes.has(w.id)).map((w) => ({ value: w.id, label: w.name })),
    [catalog, allowedWorkTypes],
  );

  const tasks = useMemo(() => {
    const wtName = new Map(catalog.work_types.map((w) => [w.id, w.name]));
    return catalog.tasks
      .filter((t) => t.active && allowedWorkTypes.has(t.work_type_id) && (!value.work_type_id || t.work_type_id === value.work_type_id))
      .map((t) => ({ value: t.id, label: t.name, hint: value.work_type_id ? undefined : wtName.get(t.work_type_id) }));
  }, [catalog, allowedWorkTypes, value.work_type_id]);

  const set = (patch: Partial<Pick>) => onChange({ ...value, ...patch });

  return (
    <div className={compact ? 'grid gap-3 sm:grid-cols-2' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-4'}>
      <Field label="Client" help="Who the work is for. Only active clients show. Pick Sevenya for internal work.">
        <SearchSelect
          options={clients}
          value={value.client_id}
          disabled={disabled}
          placeholder="Choose client"
          onChange={(id) => {
            onChange(withDefaults({ client_id: id, engagement_id: null, work_type_id: null, task_id: null }, catalog, meeting));
          }}
        />
      </Field>
      <Field label="Engagement" help="The project or SOW under the client. If the client has only one, it's filled in for you.">
        <SearchSelect
          options={engagements}
          value={value.engagement_id}
          disabled={disabled || !value.client_id}
          placeholder={value.client_id ? 'Choose engagement' : 'Pick a client first'}
          onChange={(id) => onChange(withDefaults({ ...value, engagement_id: id, work_type_id: null, task_id: null }, catalog, meeting))}
        />
      </Field>
      <Field label="Work type" help="Client Delivery for client work, Business Development for RFPs and proposals, Internal for admin. Starts on Client Delivery.">
        <SearchSelect
          options={workTypes}
          value={value.work_type_id}
          disabled={disabled || !value.engagement_id}
          placeholder={value.engagement_id ? 'Choose work type' : 'Pick an engagement'}
          onChange={(id) => onChange(withDefaults({ ...value, work_type_id: id, task_id: null }, catalog, meeting))}
        />
      </Field>
      <Field label="Task" help="What kind of work it was, e.g. Meeting(s) or Research. Start typing to search.">
        <SearchSelect
          options={tasks}
          value={value.task_id}
          disabled={disabled || !value.engagement_id}
          placeholder={value.engagement_id ? 'Search tasks' : 'Pick an engagement'}
          onChange={(id) => {
            const t = catalog.tasks.find((x) => x.id === id);
            set({ task_id: id, work_type_id: t ? t.work_type_id : value.work_type_id });
          }}
        />
      </Field>
    </div>
  );
}

export const pickComplete = (p: Pick) => !!(p.engagement_id && p.work_type_id && p.task_id);
