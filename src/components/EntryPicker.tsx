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

export function EntryPicker({ value, onChange, disabled, compact }: { value: Pick; onChange: (p: Pick) => void; disabled?: boolean; compact?: boolean }) {
  const { catalog } = useApp();

  const clients = useMemo(() => catalog.clients.filter((c) => c.active).map((c) => ({ value: c.id, label: c.name })), [catalog]);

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
      <Field label="Client">
        <SearchSelect
          options={clients}
          value={value.client_id}
          disabled={disabled}
          placeholder="Choose client"
          onChange={(id) => {
            const engs = catalog.engagements.filter((e) => e.active && e.client_id === id);
            set({ client_id: id, engagement_id: engs.length === 1 ? engs[0].id : null, work_type_id: null, task_id: null });
          }}
        />
      </Field>
      <Field label="Engagement">
        <SearchSelect
          options={engagements}
          value={value.engagement_id}
          disabled={disabled || !value.client_id}
          placeholder={value.client_id ? 'Choose engagement' : 'Pick a client first'}
          onChange={(id) => set({ engagement_id: id, work_type_id: null, task_id: null })}
        />
      </Field>
      <Field label="Work type">
        <SearchSelect
          options={workTypes}
          value={value.work_type_id}
          disabled={disabled || !value.engagement_id}
          placeholder={value.engagement_id ? 'Choose work type' : 'Pick an engagement'}
          onChange={(id) => set({ work_type_id: id, task_id: null })}
        />
      </Field>
      <Field label="Task">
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
