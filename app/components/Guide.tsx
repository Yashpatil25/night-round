import type { ReactNode } from 'react';

/** A row of numbered steps; `current` is highlighted, earlier ones are ticked. */
export function Steps({ steps, current, label = 'Progress' }: { steps: string[]; current: number; label?: string }) {
  return (
    <ol aria-label={label} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium">
      {steps.map((s, i) => (
        <li key={s} aria-current={i === current ? 'step' : undefined} className="flex items-center gap-2">
          <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold ${
            i < current ? 'bg-emerald-600 text-white' : i === current ? 'bg-ink text-lamp' : 'bg-slate-200 text-slate-500'}`}>
            {i < current ? '✓' : i + 1}
          </span>
          <span className={i === current ? 'text-ink' : 'text-slate-500'}>{s}</span>
          {i < steps.length - 1 && <span aria-hidden="true" className="h-px w-5 bg-slate-300" />}
        </li>
      ))}
    </ol>
  );
}

/** A "How this works" box: open by default on first use, one click to fold away. */
export function HowTo({ title = 'How this works', children, open = true }: { title?: string; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group rounded-2xl border border-sky-100 bg-sky-50/70 px-4 py-3 text-sm text-slate-700">
      <summary className="flex cursor-pointer list-none items-center gap-2 font-semibold text-ink">
        <span className="grid h-5 w-5 place-items-center rounded-full bg-sky-600 text-[11px] font-bold text-white" aria-hidden="true">?</span>
        {title}
        <span className="ml-auto text-xs font-normal text-slate-500 group-open:hidden">Show</span>
        <span className="ml-auto hidden text-xs font-normal text-slate-500 group-open:inline">Hide</span>
      </summary>
      <div className="mt-2 space-y-1.5">{children}</div>
    </details>
  );
}
