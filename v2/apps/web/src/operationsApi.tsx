import { useEffect, useState } from 'react';

export const merchants = {
  'spidmax-cyber': 'Spidmax Cyber', 'spidmax-wifi': 'Spidmax WiFi', 'spidmax-wallet': 'Spidmax Wallet',
};
export type Business = keyof typeof merchants;
export type Role = 'owner' | 'manager' | 'cashier' | 'screen';
export interface Actor { id: string; name: string; role: Role; business: Business | null }
export const businessName = (value: Business | null) => value ? merchants[value] : 'Unassigned';
export const methodName = (method: string) => method === 'mpesa' ? 'M-PESA' : method === 'card' ? 'Card' : method;
const fmt = new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES', currencyDisplay: 'code' });
export const kes = (minor: number) => fmt.format(minor / 100);
const zone = { timeZone: 'Africa/Nairobi' };
const time = new Intl.DateTimeFormat('en-GB', { ...zone, dateStyle: 'medium', timeStyle: 'short' });
export const stamp = (iso: string) => time.format(new Date(iso));
export const today = () => new Intl.DateTimeFormat('sv-SE', zone).format(new Date());

export class OpsError extends Error {
  constructor(readonly status: number) {
    super(({
      400: 'Check the submitted values and date range.', 401: 'Sign-in required. Use a new one-time code.',
      403: 'This action is not allowed.', 404: 'Unavailable, disabled or outside your access.',
      409: 'This record has changed or conflicts with an existing record. Refresh before continuing.',
      413: 'Too many results. Narrow your filters to 5,000 payments or fewer.',
      429: 'Too many requests. Please wait before retrying.',
    } as Record<number, string>)[status] ?? 'Operations unavailable. Check the connection and refresh.');
  }
}
export const problem = (error: unknown) => error instanceof OpsError ? error.message : new OpsError(0).message;

export async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal?.addEventListener('abort', cancel);
  const timeout = window.setTimeout(cancel, 20000);
  try {
    const response = await fetch(`/api/operations${path}`, {
      signal: abort.signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Confetti-Intent': 'operations' }, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      if (response.status === 401 && !signal?.aborted && !['/login','/me','/logout'].includes(path)) {
        window.dispatchEvent(new Event('operations-expired'));
      }
      throw new OpsError(response.status);
    }
    const type = response.headers.get('content-type') ?? '';
    if (path.startsWith('/export.csv') && type.includes('text/csv')) return await response.blob() as T;
    if (!type.includes('application/json')) throw new OpsError(0);
    return await response.json() as T;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

// Never show a previous business, search or record while a new request resolves.
export function useRead<T>(path: string, revision = 0) {
  const [attempt, retry] = useState(0);
  const key = JSON.stringify([path, revision, attempt]);
  const [result, set] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    request<T>(path, undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) set({ key, data });
    }).catch(error => {
      if (!controller.signal.aborted) set({ key, error: problem(error) });
    });
    return () => controller.abort();
  }, [path, key]);
  return { ...(result?.key === key ? result : {}), reload: () => retry(n => n + 1) };
}
export function Loading({ error, reload }: { error?: string; reload: () => void }) {
  return error ? <div role="alert">{error}<button onClick={reload}>Retry</button></div> : <p role="status">Loading…</p>;
}

export function MerchantOptions() {
  return <>{Object.entries(merchants).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</>;
}
