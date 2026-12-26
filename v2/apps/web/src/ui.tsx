import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PaymentSummary } from '@confetti/contracts';

const methods = { mpesa: 'M-PESA', card: 'Card' };
const statuses = ['succeeded', 'pending', 'failed'] as const;
const money = new Intl.NumberFormat('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const zone = { timeZone: 'Africa/Nairobi' };
const date = new Intl.DateTimeFormat('en-GB', { ...zone, dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('en-GB', { ...zone, timeStyle: 'short' });
const size = 8;

function usePayments(onSuccess?: (batch: PaymentSummary[]) => void) {
  const [rows, setRows] = useState<PaymentSummary[]>([]);
  const [updated, setUpdated] = useState<Date>();
  const [error, setError] = useState(false);
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState<{ text: string }>();
  const refresh = useRef(() => {});

  useEffect(() => {
    let active: AbortController | undefined;
    let disposed = false;
    let queued = false;
    const seen = new Set<string>();
    let initialized = false;
    let source: EventSource | undefined;
    async function load() {
      if (document.hidden || disposed) return;
      if (active) { queued = true; return; }
      const request = active = new AbortController();
      const timeout = window.setTimeout(() => request.abort(), 9000);
      setBusy(true);
      try {
        const response = await fetch('/api/payments', { signal: request.signal, cache: 'no-store' });
        if (response.status === 401) {
          if (!disposed) { setLocked(true); setError(false); source?.close(); }
          return;
        }
        if (!response.ok) throw new Error();
        const data: PaymentSummary[] = await response.json();
        const simulated = data.filter(p => p.isSimulated === true);
        if (request.signal.aborted) throw new Error();
        const batch: PaymentSummary[] = [];
        for (const p of simulated) {
          if (p.status === 'succeeded' && !seen.has(p.id)) {
            seen.add(p.id);
            batch.push(p);
          }
        }
        const count = batch.length;
        if (initialized && count && onSuccess) onSuccess(batch.reverse());
        if (initialized && count && !onSuccess) setNotice({ text: `${count} new simulated payment${count === 1 ? '' : 's'} succeeded.` });
        initialized = true;
        setRows(simulated);
        setUpdated(new Date());
        setError(false);
        setLocked(false);
      } catch {
        if (!disposed) setError(true);
      } finally {
        clearTimeout(timeout);
        active = undefined;
        if (!disposed) {
          setBusy(false);
          if (queued) { queued = false; void load(); }
        }
      }
    }
    refresh.current = load;
    void load();
    const timer = setInterval(load, 5000);
    source = typeof EventSource === 'undefined' ? undefined : new EventSource('/api/payments/events');
    const onUpdate = () => { void load(); };
    // EventSource fires 'open' on the initial connection and on every
    // automatic reconnect; resync through load() so events missed while
    // disconnected are recovered from GET /api/payments. load() queues a
    // follow-up fetch if one is already in flight.
    source?.addEventListener('open', onUpdate);
    source?.addEventListener('payment', onUpdate);
    document.addEventListener('visibilitychange', load);
    return () => {
      disposed = true;
      active?.abort();
      clearInterval(timer);
      source?.removeEventListener('open', onUpdate);
      source?.removeEventListener('payment', onUpdate);
      source?.close();
      document.removeEventListener('visibilitychange', load);
    };
  }, [onSuccess]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return { rows, updated, error, locked, busy, notice, refresh };
}

export function AccessGate() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/access', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (response.status === 429) {
        setError('Too many attempts. Try again shortly.');
        setBusy(false);
        return;
      }
      if (!response.ok) throw new Error();
      // Reload so the new cookie and a fresh EventSource start clean.
      window.location.reload();
    } catch {
      setError('Invalid access code');
      setBusy(false);
    }
  }
  return <main className="accessGateWrap">
    <form className="accessGate" onSubmit={submit}>
      <h1>Access required</h1>
      <p>Enter the access code to view payments.</p>
      <label>Access code
        <input type="password" aria-label="Access code" autoComplete="current-password" value={token} onChange={e => setToken(e.target.value)} />
      </label>
      {error && <div role="alert" className="accessError">{error}</div>}
      <button type="submit" disabled={busy || !token}>{busy ? 'Checking…' : 'Unlock'}</button>
    </form>
  </main>;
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
  const { rows, updated, error, locked, busy, notice, refresh } = usePayments();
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
  if (locked) return <AccessGate/>;

  return <main>
    <header><div className="brand"><svg width="34" height="34" viewBox="-17 -17 34 34" aria-hidden="true">
      {Array.from({ length: 10 }, (_, i) => <rect key={i} x="-2.2" y="-16" width="4.4" height="11" rx="2" transform={`rotate(${36*i})`} fill={i % 3 ? 'currentColor' : '#d79c35'} />)}
    </svg>confetti</div><div className="sandbox"><b>Sandbox</b> Simulated only · No real money</div></header>
    <div className="heading"><h1>Payments</h1><a className="counterLink" href="/screen">Counter screen</a><div className="sync">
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

function Orbit({ paid }: { paid: boolean }) {
  return <svg className="orbit" viewBox="-150 -150 300 300" aria-hidden="true" fill="none" stroke="currentColor">
    <defs><linearGradient id="sealGold" x2="1" y2="1">
      <stop stopColor="#fff3bd"/><stop offset=".55" stopColor="#fac96c"/><stop offset="1" stopColor="#cb8932"/>
    </linearGradient></defs>
    <circle r="133" strokeDasharray="1 6" opacity=".65"/>
    <g className="orbitSpin">
      {Array.from({length: 12}, (_, i) => <g key={i} transform={`rotate(${15*i})`}>
        <ellipse rx="116" ry="116" opacity={paid ? .13 : .39}/>
        {i%3===0 && <circle cx="116" r="4" fill="#ffdc8f"/>}
      </g>)}
      <path fill="#ffdc8f" d="M0-145Q1-132 12-132Q1-131 0-119Q-1-131-12-132Q-1-132 0-145"/>
    </g>
    <g className="orbitCore">
      <circle r="91" fill="url(#sealGold)" strokeWidth="3"/>
      <circle r="83" stroke="#80591e" opacity=".55"/>
      {paid ? <path className="orbitTick" d="M-38 1L-10 29L41-26" stroke="#073a30" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round"/>
        : Array.from({length:10}, (_,i) => <rect key={i} transform={`rotate(${36*i})`} x="-7" y="-53" width="14" height="37" rx="7" stroke="none" fill="#073a30"/>)}
    </g>
  </svg>;
}

function useFullscreen() {
  const [full, setFull] = useState(!!document.fullscreenElement);
  const [failed, fail] = useState(false);
  useEffect(() => {
    const sync = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  async function toggle() {
    fail(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { fail(true); }
  }
  return document.fullscreenEnabled && <>
    <button onClick={toggle}>{full ? 'Exit fullscreen' : 'Fullscreen'}</button>
    {failed && <span role="status">Fullscreen unavailable</span>}
  </>;
}

const sample = { amountMinor: 125000, method: 'mpesa', id: 'SAMPLE', payerLabel: null } as const;
const amount = (p: Pick<PaymentSummary, 'amountMinor'>) => money.format(p.amountMinor / 100);

export function Counter() {
  const [queue, enqueue] = useState<PaymentSummary[]>([]);
  const [preview, previewing] = useState(false);
  const receive = useRef((batch: PaymentSummary[]) => {
    previewing(false);
    enqueue(q => [...q, ...batch]);
  }).current;
  const { rows, updated, error, locked, busy, refresh } = usePayments(receive);
  const current = preview ? sample : queue[0];
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => {
      if (current === sample) previewing(false);
      else enqueue(q => q.slice(1));
    }, 7000);
    return () => clearTimeout(timer);
  }, [current]);
  const recent = rows.filter(p => p.status === 'succeeded')
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0,4);
  const fullscreen = useFullscreen();
  if (locked) return <AccessGate/>;
  return <div className="counter">
    <div className="ctBar">
      <div className="ctLogo">✳ confetti</div>
      <strong>Sandbox · Simulated only · No real money</strong>
      <nav><a href="/">Dashboard</a>{fullscreen}</nav>
    </div>
    <div className="ctBody">
      <div className="ctStage">
        <Orbit paid={!!current}/>
        <div aria-live="polite" aria-atomic="true" className="ctMessage">
          <div key={current?.id}>
          {current ? <>
            <b>{preview ? 'Preview sample' : 'Payment successful'}</b>
            <h1 style={{fontSize:`min(15cqw, ${150/amount(current).length}cqw, 15vh)`}}><small>KES</small> {amount(current)}</h1>
            <div>{methods[current.method]} · Ref {current.id.slice(-6)}</div>
            {current.payerLabel && <div className="ctPayer">From {current.payerLabel}</div>}
          </> : <>
            <b>Counter screen</b>
            <h1>{error ? 'Connection lost' : updated ? 'Waiting for payment' : 'Connecting…'}</h1>
            <div>{error ? 'Updates paused' : 'Simulated payments appear here'}</div>
          </>}
        </div>
        </div>
        <button disabled={!!current} onClick={() => previewing(true)}><span aria-hidden="true">▷</span> Preview</button>
      </div>
      <aside>
        <h2>Recent successes</h2>
        <div className="ctConnection" role="status">
          {error ? <><span>Offline · {updated ? `Last sync ${time.format(updated)} EAT` : 'Load failed'}</span>
            <button disabled={busy} onClick={() => refresh.current()}>Retry</button></>
            : updated ? '● Connected' : 'Loading payments…'}
        </div>
        {recent.map(p => <div className="ctRow" key={p.id}>
          <strong>KES {amount(p)}</strong>
          <div><Icon name={p.method}/> {methods[p.method]} · {p.id.slice(-6)}
            <time>{time.format(new Date(p.createdAt))} EAT</time></div>
          {p.payerLabel && <div className="ctPayer">From {p.payerLabel}</div>}
        </div>)}
        {updated && !recent.length && <div className="ctRow">No successful payments yet.</div>}
      </aside>
    </div>
  </div>;
}
