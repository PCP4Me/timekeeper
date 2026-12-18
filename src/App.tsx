/** App shell: header navigation and page routing. */
import { AppProvider, useApp, useRoute } from './state';
import { ToastProvider, Spinner, cx } from './components/ui';
import Track from './pages/Track';
import Week from './pages/Week';
import Reports from './pages/Reports';
import Dashboard, { Team } from './pages/Dashboard';
import MonthEnd from './pages/MonthEnd';
import Bill from './pages/Bill';
import Clients from './pages/admin/Clients';
import WorkTypes from './pages/admin/WorkTypes';
import People from './pages/admin/People';
import Settings from './pages/admin/Settings';
import Import from './pages/admin/Import';
import { money } from './format';
import { exitViewAs } from './api';

const MAIN_NAV = [
  ['/track', 'Track', false],
  ['/week', 'Week', false],
  ['/reports', 'Reports', false],
  ['/bill', 'My bill', false],
  ['/dashboard', 'Dashboard', true],
  ['/team', 'Team', true],
  ['/monthend', 'Month end', true],
] as const;

const ADMIN_NAV = [
  ['/admin/clients', 'Clients'],
  ['/admin/work-types', 'Work types'],
  ['/admin/people', 'People'],
  ['/admin/settings', 'Settings'],
  ['/admin/import', 'Import'],
] as const;

function Shell() {
  const { me, isAdmin } = useApp();
  const { path } = useRoute();
  const page = (() => {
    if (!isAdmin && !['/track', '/week', '/reports', '/bill'].includes(path)) return <Track />;
    switch (path) {
      case '/week': return <Week />;
      case '/reports': return <Reports />;
      case '/bill': return <Bill />;
      case '/dashboard': return <Dashboard />;
      case '/team': return <Team />;
      case '/monthend': return <MonthEnd />;
      case '/admin/clients': return <Clients />;
      case '/admin/work-types': return <WorkTypes />;
      case '/admin/people': return <People />;
      case '/admin/settings': return <Settings />;
      case '/admin/import': return <Import />;
      default: return <Track />;
    }
  })();
  const link = (to: string, label: string) => (
    <a key={to} href={`#${to}`} className={cx('rounded-md px-3 py-1.5 text-sm font-medium', path === to || (to === '/track' && path === '/') ? 'bg-white/15 text-white' : 'text-brand-100 hover:bg-white/10 hover:text-white')}>
      {label}
    </a>
  );
  return (
    <div className="min-h-screen">
      {me.viewed_by && (
        <div className="flex items-center justify-center gap-3 bg-amber-400 px-4 py-2 text-sm font-medium text-amber-950">
          You ({me.viewed_by}) are viewing Timekeeper as {me.user.name}. This is exactly what they see. Read-only: nothing you click can change their data.
          <button className="rounded bg-amber-950 px-3 py-1 text-xs font-semibold text-white" onClick={exitViewAs}>Exit</button>
        </div>
      )}
      <header className="bg-brand-800">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <a href="#/track" className="flex items-center gap-2 font-semibold text-white">
            <svg viewBox="0 0 32 32" className="h-6 w-6"><circle cx="16" cy="16" r="14" fill="white" fillOpacity=".15" /><path d="M16 8v8l5 3" stroke="white" strokeWidth="3" fill="none" strokeLinecap="round" /></svg>
            Timekeeper
          </a>
          <nav className="flex flex-wrap gap-1">{MAIN_NAV.filter(([, , admin]) => !admin || isAdmin).map(([to, label]) => link(to, label))}</nav>
          <div className="ml-auto text-right text-sm text-brand-100">
            <div className="font-medium text-white">{me.user.name}</div>
            {!isAdmin && me.pay_rates.length > 0 && (
              <div className="text-xs" title="Your pay rates">{me.pay_rates.map((r) => `${r.client_name}${r.engagement_name ? ` / ${r.engagement_name}` : ''} ${money(r.rate_cents)}/h${r.effective_from ? ` from ${r.effective_from}` : ''}`).join(' · ')}</div>
            )}
          </div>
        </div>
        {isAdmin && (
          <div className="border-t border-white/10">
            <nav className="mx-auto flex max-w-7xl flex-wrap gap-1 px-4 py-1.5">
              <span className="py-1.5 pr-2 text-xs uppercase tracking-wide text-brand-100/70">Admin</span>
              {ADMIN_NAV.map(([to, label]) => link(to, label))}
            </nav>
          </div>
        )}
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">{page}</main>
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AppProvider
        fallback={(error) =>
          error ? (
            <div className="mx-auto mt-24 max-w-md rounded-lg border border-stone-200 bg-white p-6 text-center shadow-sm">
              <h1 className="mb-2 text-lg font-semibold">Can't open Timekeeper</h1>
              <p className="text-sm text-stone-600">{error}</p>
              <button className="mt-4 text-sm text-brand-700 underline" onClick={() => window.location.reload()}>Try again</button>
            </div>
          ) : <Spinner />
        }
      >
        <Shell />
      </AppProvider>
    </ToastProvider>
  );
}
