/** Thin fetch wrapper for the Worker API. Errors carry the server's message. */

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** Admin "View as": #/track?as=5 switches the session to that person, read-only, until Exit. */
const VIEW_AS_KEY = 'tk.viewAs';
{
  const m = window.location.hash.match(/[?&]as=(\d+)/);
  if (m) sessionStorage.setItem(VIEW_AS_KEY, m[1]);
}
export function exitViewAs(): void {
  sessionStorage.removeItem(VIEW_AS_KEY);
  window.location.hash = '/admin/people';
  window.location.reload();
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {}, credentials: 'same-origin' };
  const viewAs = sessionStorage.getItem(VIEW_AS_KEY);
  if (viewAs) (init.headers as Record<string, string>)['x-view-as'] = viewAs;
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`/api${path}`, init);
  } catch {
    // An expired Cloudflare sign-in redirects the request to the login page, which the browser blocks.
    throw new ApiError('This was not saved: the connection dropped or your sign-in expired. Open time.sevenya.com in a new tab to check you are signed in, then come back to this tab and try again. What you typed here is kept.', 0);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    // Cloudflare's firewall answers with an HTML "you have been blocked" page.
    if (!data && res.status === 403 && /have been blocked/i.test(text)) {
      throw new ApiError("Cloudflare's firewall blocked this request, so it was not saved. What you typed here is kept. Tell Marc what you were saving so the rule can be fixed.", 403);
    }
    // Cloudflare Access returns an HTML login page when the session has expired.
    if (res.status === 401 || (!data && res.status === 403)) {
      throw new ApiError('Your sign-in expired, so this was not saved. Open time.sevenya.com in a new tab and sign in, then come back to this tab and press Save again. What you typed here is kept.', res.status);
    }
    throw new ApiError((data as { error?: string } | null)?.error ?? `Request failed (${res.status})`, res.status);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

/** Build a query string, dropping empty values. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}
