/** Accessible type-to-filter combobox. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { cx } from './ui';

export interface Option {
  value: number;
  label: string;
  hint?: string;
}

export function SearchSelect({
  options, value, onChange, placeholder = 'Search…', disabled, autoFocus,
}: {
  options: Option[];
  value: number | null;
  onChange: (value: number | null) => void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const selected = options.find((o) => o.value === value) ?? null;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    const words = q.split(/\s+/);
    return options.filter((o) => words.every((w) => `${o.label} ${o.hint ?? ''}`.toLowerCase().includes(w)));
  }, [options, query]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  useEffect(() => setActive(0), [query, open]);

  const choose = (o: Option) => {
    onChange(o.value);
    setQuery('');
    setOpen(false);
  };

  return (
    <div ref={wrap} className="relative">
      <input
        ref={input}
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        autoFocus={autoFocus}
        disabled={disabled}
        className="block w-full rounded-md border border-stone-300 bg-white px-3 py-2 pr-8 text-sm shadow-xs placeholder:text-stone-400 focus:border-brand-600 focus:outline-none disabled:bg-stone-100"
        placeholder={selected ? selected.label : placeholder}
        value={open ? query : selected?.label ?? ''}
        onFocus={() => setOpen(true)}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, filtered.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          else if (e.key === 'Enter' && open && filtered[active]) { e.preventDefault(); choose(filtered[active]); }
          else if (e.key === 'Escape') { setOpen(false); setQuery(''); }
          else if (e.key === 'Tab' && open && query && filtered[active]) choose(filtered[active]);
        }}
      />
      <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-stone-400">▾</span>
      {open && !disabled && (
        <ul id={`${id}-list`} role="listbox" className="absolute z-30 mt-1 max-h-64 w-full overflow-auto rounded-md border border-stone-200 bg-white py-1 text-sm shadow-lg">
          {filtered.length === 0 && <li className="px-3 py-2 text-stone-500">No matches</li>}
          {filtered.map((o, i) => (
            <li
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={cx('flex cursor-pointer items-baseline justify-between gap-3 px-3 py-1.5', i === active && 'bg-brand-50', o.value === value && 'font-medium')}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => { e.preventDefault(); choose(o); }}
            >
              <span>{o.label}</span>
              {o.hint && <span className="truncate text-xs text-stone-500">{o.hint}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
