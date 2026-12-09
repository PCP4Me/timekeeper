/** App-wide data: the signed-in user and the catalog used by every picker. */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api';
import type { Catalog, Me } from './types';

interface AppState {
  me: Me;
  catalog: Catalog;
  isAdmin: boolean;
  reloadCatalog: () => Promise<void>;
}

const Ctx = createContext<AppState | null>(null);

export function AppProvider({ children, fallback }: { children: ReactNode; fallback: (error: string | null) => ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reloadCatalog = useCallback(async () => {
    setCatalog(await api.get<Catalog>('/catalog'));
  }, []);

  useEffect(() => {
    Promise.all([api.get<Me>('/me'), api.get<Catalog>('/catalog')])
      .then(([m, c]) => { setMe(m); setCatalog(c); })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (!me || !catalog) return <>{fallback(error)}</>;
  return <Ctx.Provider value={{ me, catalog, isAdmin: me.user.role === 'admin', reloadCatalog }}>{children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppProvider');
  return v;
}

/** Tiny hash router: "#/reports?from=2026-12-01" -> { path: '/reports', params }. */
export function useRoute(): { path: string; params: URLSearchParams; go: (to: string) => void } {
  const read = () => {
    const raw = window.location.hash.replace(/^#/, '') || '/track';
    const [path, query = ''] = raw.split('?');
    return { path, params: new URLSearchParams(query) };
  };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return { ...route, go: (to: string) => { window.location.hash = to; } };
}
