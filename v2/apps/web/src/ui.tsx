import { useEffect, useRef, useState } from 'react';
import type { PaymentSummary } from '@confetti/contracts';

const methods = { mpesa: 'M-PESA', card: 'Card' };
const statuses = ['succeeded', 'pending', 'failed'] as const;
const money = new Intl.NumberFormat('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const zone = { timeZone: 'Africa/Nairobi' };
const date = new Intl.DateTimeFormat('en-GB', { ...zone, dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('en-GB', { ...zone, timeStyle: 'short' });
const size = 8;

function usePayments() {
  const [rows, setRows] = useState<PaymentSummary[]>([]);
  const [updated, setUpdated] = useState<Date>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState<{ text: string }>();
  const refresh = useRef(() => {});

  useEffect(() => {
    let active: AbortController | undefined;
    let disposed = false;
    const seen = new Set<string>();
    let initialized = false;
    async function load() {
      if (active || document.hidden || disposed) return;
      const request = active = new AbortController();
      const timeout = window.setTimeout(() => request.abort(), 9000);
      setBusy(true);
      try {
        const response = await fetch('/api/payments', { signal: request.signal, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const data: PaymentSummary[] = await response.json();
        const simulated = data.filter(p => p.isSimulated === true);
        if (request.signal.aborted) throw new Error();
        let count = 0;
        for (const p of simulated) {
          if (p.status === 'succeeded' && !seen.has(p.id)) {
            seen.add(p.id);
            count++;
          }
        }
        if (initialized && count) setNotice({ text: `${count} new simulated payment${count === 1 ? '' : 's'} succeeded.` });
        initialized = true;
        setRows(simulated);
        setUpdated(new Date());
        setError(false);
      } catch {
        if (!disposed) setError(true);
      } finally {
        clearTimeout(timeout);
        active = undefined;
        if (!disposed) setBusy(false);
      }
    }
    refresh.current = load;
    void load();
    const timer = setInterval(load, 5000);
    document.addEventListener('visibilitychange', load);
    return () => {
      disposed = true;
      active?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return { rows, updated, error, busy, notice, refresh };
}

const paths = {
  refresh: 'M20 10a8 8 0 1 0 0 5M20 4v6h-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  card: 'M2 5h20v14H2zM2 10h20M6 15h3',
  mpesa: 'M6 2h12v20H6zM11 18h2',
  succeeded: 'M5 12l5 5 9-10', pending: 'M12 5v7l5 3', failed: 'M7 7l10 10M17 7L7 17',
  left: 'M15 6l-6 6 6 6', right: 'M9 6l6 6-6 6',
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function Artwork() {
  return <svg className="art" viewBox="0 0 600 260" preserveAspectRatio="none" aria-hidden="true">
    {Array.from({ length: 38 }, (_, i) => <path key={i} fill="none" stroke="#f4cb75" opacity={.24 + i / 100}
      d={`M0 ${280+i*3} C210 ${260-i*9} 310 ${-130+i*16} 660 ${135-i*6}`} />)}
    {[[310,69,17],[493,154,30],[530,116,9],[215,173,10],[410,47,6]].map(([x,y,r]) =>
      <path key={x} transform={`translate(${x} ${y}) scale(${r})`} fill="#ffda88" d="M0-1Q.08-.08 1 0Q.08.08 0 1Q-.08.08-1 0Q-.08-.08 0-1" />)}
  </svg>;
}

export function Dashboard() {
  const { rows, updated, error, busy, notice, refresh } = usePayments();
  const [query, search] = useState('');
  const [status, setStatus] = useState('');
  const [method, setMethod] = useState('');
  const [index, go] = useState(0);
  const successes = rows.filter(p => p.status === 'succeeded');
  const total = successes.reduce((sum, p) => sum + p.amountMinor, 0);
  const matches = rows.filter(p => p.id.toLowerCase().includes(query.trim().toLowerCase()) &&
    (!status || status === p.status) && (!method || method === p.method));
  const page = Math.min(index, Math.max(0, Math.ceil(matches.length / size) - 1));
  const start = page * size;
  const reset = () => { search(''); setMethod(''); setStatus(''); go(0); };

  return <main>
    <header><div className="brand"><svg width="34" height="34" viewBox="-17 -17 34 34" aria-hidden="true">
      {Array.from({ length: 10 }, (_, i) => <rect key={i} x="-2.2" y="-16" width="4.4" height="11" rx="2" transform={`rotate(${36*i})`} fill={i % 3 ? 'currentColor' : '#d79c35'} />)}
    </svg>confetti</div><div className="sandbox"><b>Sandbox</b> Simulated only · No real money</div></header>
    <div className="heading"><h1>Payments</h1><div className="sync">
      {updated && <small>{error ? 'Last synced' : 'Updated'} {time.format(updated)} EAT</small>}
      <button disabled={busy} onClick={() => refresh.current()}><Icon name="refresh"/>Refresh</button>
    </div></div>
    <section className="hero" aria-label="Simulated payment overview">
      <Artwork/><div className="label">Successful volume</div>
      <div className="total"><span>KES</span> {updated ? money.format(total / 100) : '—'}</div>
      <div className="stats">{statuses.map(s => <div key={s} className={s}>
        <i><Icon name={s}/></i><span>{s}</span><strong>{updated ? rows.filter(p => p.status === s).length : '—'}</strong>
      </div>)}</div>
    </section>
    <div role="status" aria-live="polite">{notice && <p>✓ {notice.text}</p>}</div>
    {error && <div role="alert">{updated ? 'Refresh failed. Showing last synced payments.' : 'Could not load payments.'}
      <button disabled={busy} onClick={() => refresh.current()}>Retry</button></div>}
    <section className="panel" aria-label="Payment activity">
      <div className="tools"><h2>Activity <span>{updated ? matches.length : '—'}</span></h2>
        <label><Icon name="search"/><input type="search" placeholder="Search payment ID" aria-label="Search payment ID" value={query} onChange={e => { search(e.target.value); go(0); }}/></label>
        <select aria-label="Status" value={status} onChange={e => { setStatus(e.target.value); go(0); }}>
          <option value="">All statuses</option>{statuses.map(s => <option key={s} value={s}>{s[0].toUpperCase()+s.slice(1)}</option>)}
        </select>
        <select aria-label="Method" value={method} onChange={e => { setMethod(e.target.value); go(0); }}>
          <option value="">All methods</option>{Object.entries(methods).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
        </select><button className="reset" onClick={reset}>Reset</button>
      </div>
      <div className="grid labels"><span>Payment ID</span><span>Method</span><span>Date & time (EAT)</span><span>Status</span><span>Amount</span></div>
      {matches.slice(start,start+size).map(p => <article key={p.id} className="grid">
        <code title={p.id} tabIndex={0}>{p.id}</code>
        <span className="method"><Icon name={p.method}/>{methods[p.method]}</span>
        <time dateTime={p.createdAt}>{date.format(new Date(p.createdAt))} · {time.format(new Date(p.createdAt))}</time>
        <span className={`pill ${p.status}`}>{p.status}</span>
        <strong>KES {money.format(p.amountMinor / 100)}</strong>
      </article>)}
      {!matches.length && <div className="empty">{!updated ? busy ? 'Loading payments…' : 'Payments unavailable' : rows.length ? 'No matching payments. Try resetting the filters.' : 'No simulated payments yet.'}</div>}
      {!!matches.length && <footer>Showing {start+1}–{Math.min(start+size,matches.length)} of {matches.length}
        <button aria-label="Previous page" disabled={!page} onClick={() => go(page-1)}><Icon name="left"/></button>
        <button aria-label="Next page" disabled={start+size >= matches.length} onClick={() => go(page+1)}><Icon name="right"/></button>
      </footer>}
    </section>
  </main>;
}
