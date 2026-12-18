/** Admin: work types, their tasks, and the QuickBooks item each work type bills as. */
import { useState } from 'react';
import { api } from '../../api';
import { useApp } from '../../state';
import type { Catalog, WorkType } from '../../types';
import { Badge, Button, Card, Checkbox, Input, Select, Spinner, useAction, useLoad } from '../../components/ui';

export default function WorkTypes() {
  const { reloadCatalog } = useApp();
  const [refresh, setRefresh] = useState(0);
  const [cat] = useLoad(() => api.get<Catalog>('/catalog?all=1'), [refresh]);
  const [items] = useLoad(() => api.get<{ id: string; name: string }[]>('/qbo/items').catch(() => [] as { id: string; name: string }[]), []);
  const [newWt, setNewWt] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const { busy, run } = useAction();
  const done = () => { setRefresh((n) => n + 1); reloadCatalog(); };

  if (!cat) return <Spinner />;
  const wts = cat.work_types.filter((w) => (showInactive || w.active) && w.name !== 'Unmapped (MinuteDock)');
  return (
    <div className="space-y-5">
      <Card title="Add a work type">
        <div className="flex flex-wrap items-center gap-2">
          <Input className="max-w-sm" value={newWt} placeholder="e.g. Contract Negotiation" onChange={(e) => setNewWt(e.target.value)} />
          <Button variant="primary" disabled={!newWt.trim()} busy={busy} onClick={() => run(async () => { await api.post('/work-types', { name: newWt }); setNewWt(''); done(); }, 'Work type added')}>Add</Button>
          <span className="text-xs text-stone-500">New work types are offered on every engagement; narrow that per engagement on the Clients screen.</span>
          <span className="ml-auto"><Checkbox label="Show inactive" checked={showInactive} onChange={setShowInactive} /></span>
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {wts.map((w) => <WorkTypeCard key={w.id} wt={w} catalog={cat} items={items ?? []} showInactive={showInactive} onChanged={done} />)}
      </div>
    </div>
  );
}

function WorkTypeCard({ wt, catalog, items, showInactive, onChanged }: { wt: WorkType; catalog: Catalog; items: { id: string; name: string }[]; showInactive: boolean; onChanged: () => void }) {
  const [name, setName] = useState(wt.name);
  const [newTask, setNewTask] = useState('');
  const { run } = useAction();
  const tasks = catalog.tasks.filter((t) => t.work_type_id === wt.id && (showInactive || t.active));
  const patchWt = (body: Record<string, unknown>, msg: string) => run(async () => { await api.patch(`/work-types/${wt.id}`, body); onChanged(); }, msg);
  return (
    <Card
      title={<span className="flex items-center gap-2"><Input className="py-1 font-semibold" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== wt.name && name.trim() && patchWt({ name }, 'Renamed')} />{!wt.active && <Badge>Inactive</Badge>}</span>}
      actions={<Button size="sm" variant="ghost" onClick={() => patchWt({ active: !wt.active }, wt.active ? 'Deactivated' : 'Reactivated')}>{wt.active ? 'Deactivate' : 'Reactivate'}</Button>}
    >
      <div className="mb-3 flex items-center gap-2 text-sm">
        <span className="text-stone-500">QuickBooks item:</span>
        {items.length ? (
          <Select className="max-w-xs py-1" value={wt.qbo_item_id ?? ''} onChange={(e) => patchWt({ qbo_item_id: e.target.value || null, qbo_item_name: items.find((i) => i.id === e.target.value)?.name ?? null }, 'QuickBooks item saved')}>
            <option value="">Use the default item</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </Select>
        ) : <span>{wt.qbo_item_name ?? 'Default item'}</span>}
      </div>
      <ul className="divide-y divide-stone-100 text-sm">
        {tasks.map((t) => (
          <li key={t.id} className="flex items-center justify-between py-1.5">
            <span className={t.active ? '' : 'text-stone-400 line-through'}>{t.name} {t.billable === 0 && <Badge>Not billable</Badge>}</span>
            <span className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => { const n = prompt('Rename task', t.name); if (n && n.trim() && n !== t.name) run(async () => { await api.patch(`/tasks/${t.id}`, { name: n }); onChanged(); }, 'Task renamed'); }}>Rename</Button>
              <Button size="sm" variant="ghost" onClick={() => run(async () => { await api.patch(`/tasks/${t.id}`, { billable: t.billable === 0 }); onChanged(); }, t.billable === 0 ? 'Task is billable' : 'Task is not billable')}>{t.billable === 0 ? 'Make billable' : 'Make non-billable'}</Button>
              <Button size="sm" variant="ghost" onClick={() => run(async () => { await api.patch(`/tasks/${t.id}`, { active: !t.active }); onChanged(); })}>{t.active ? 'Deactivate' : 'Reactivate'}</Button>
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex gap-2">
        <Input className="py-1" value={newTask} placeholder="New task, e.g. Redlining" onChange={(e) => setNewTask(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && newTask.trim() && run(async () => { await api.post('/tasks', { work_type_id: wt.id, name: newTask }); setNewTask(''); onChanged(); }, 'Task added')} />
        <Button size="sm" disabled={!newTask.trim()} onClick={() => run(async () => { await api.post('/tasks', { work_type_id: wt.id, name: newTask }); setNewTask(''); onChanged(); }, 'Task added')}>Add task</Button>
      </div>
    </Card>
  );
}
