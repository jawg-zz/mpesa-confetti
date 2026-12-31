import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ScreenControls, useScreenSettings, type ScreenPolicy } from './counterSettings';
import { useCounterAudio } from './counterAudio';
import { CelebrationScene, TrophyArtwork, celebrationStyles, type CelebrationStyle } from './counterCelebrations';
import { usePaymentStream } from './paymentStream';
import type { PaymentSummary } from '@confetti/contracts';

const methods = { mpesa: 'M-PESA', card: 'Card' };
const statuses = ['succeeded', 'pending', 'failed'] as const;
const money = new Intl.NumberFormat('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const zone = { timeZone: 'Africa/Nairobi' };
const date = new Intl.DateTimeFormat('en-GB', { ...zone, dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('en-GB', { ...zone, timeStyle: 'short' });
const size = 8;

export interface PayConfig { merchant: string; paybill: string; realPayments: boolean; sandbox: boolean; }

/** Public GET /api/config (no-store, 9s abort like the payments loader).
 *  Defaults to sandbox (realPayments false) until the config loads or if
 *  it fails, so simulated-only behavior is never silently replaced. */
export function usePayConfig() {
  const [config, setConfig] = useState<PayConfig | null>(null);
  useEffect(() => {
    const request = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), 9000);
    void (async () => {
      try {
        const response = await fetch('/api/config', { signal: request.signal, cache: 'no-store' });
        if (!response.ok || request.signal.aborted) return;
        const data = await response.json() as Partial<PayConfig>;
        if (request.signal.aborted) return;
        setConfig({
          merchant: typeof data.merchant === 'string' && data.merchant ? data.merchant : 'Spidmax',
          paybill: typeof data.paybill === 'string' ? data.paybill : '',
          realPayments: data.realPayments === true,
          sandbox: data.sandbox !== false,
        });
      } catch { /* keep sandbox default */ } finally { clearTimeout(timeout); }
    })();
    return () => { clearTimeout(timeout); request.abort(); };
  }, []);
  return config;
}

function usePayments(onSuccess?: (batch: PaymentSummary[]) => void, realPayments = false, onDenied?: () => void) {
  const [rows, setRows] = useState<PaymentSummary[]>([]);
  const [updated, setUpdated] = useState<Date>();
  const [error, setError] = useState(false);
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState<{ text: string }>();
  const refresh = useRef(() => {});

  const snapshot = useRef((_json: string) => {});
  const stream = usePaymentStream(refresh, locked, realPayments, onDenied ? snapshot : undefined);

  useEffect(() => {
    let active: AbortController | undefined;
    let disposed = false;
    let queued = false;
    const seen = new Set<string>();
    let initialized = false;

    let sequence = 0;
    function commit(data: PaymentSummary[]) {
      if (onDenied) {
        // Registered displays receive a redacted success-only snapshot. Never
        // render a staff response if a different session took over the cookie.
        if (!Array.isArray(data) || data.some(p => p.status !== 'succeeded' || 'business' in p || 'payerLabel' in p || 'providerReference' in p || 'providerTransaction' in p)) {
          if (!disposed) onDenied();
          return;
        }
        data = data.map(({ id, status, amountMinor, currency, method, createdAt }) => ({
          id, status, amountMinor, currency, method, createdAt, isSimulated: false, payerLabel: null,
        }));
      }
      const simulated = data.filter(p => realPayments ? p.isSimulated === false : p.isSimulated === true);
      const batch: PaymentSummary[] = [];
      for (const p of simulated) {
        if (p.status === 'succeeded' && !seen.has(p.id)) {
          seen.add(p.id);
          batch.push(p);
        }
      }
      const count = batch.length;
      if (initialized && count && onSuccess) onSuccess(batch.reverse());
      if (initialized && count && !onSuccess) setNotice({ text: `${count} new ${realPayments ? 'live' : 'simulated'} payment${count === 1 ? '' : 's'} succeeded.` });
      initialized = true;
      setRows(simulated);
      setUpdated(new Date());
      setError(false);
      setLocked(false);
    }
    snapshot.current = json => {
      if (disposed || !onDenied) return;
      try {
        commit(JSON.parse(json));
        sequence++;
      } catch { void load(); }
    };
    async function load() {
      if (document.hidden || disposed) return;
      if (active) { queued = true; return; }
      const started = sequence;
      const request = active = new AbortController();
      const timeout = window.setTimeout(() => request.abort(), 9000);
      setBusy(true);
      try {
        const response = await fetch(onDenied ? '/api/operations/payments' : '/api/payments', { signal: request.signal, cache: 'no-store' });
        if (response.status === 401 || (onDenied && [403, 404].includes(response.status))) {
          if (!disposed) onDenied?.();
          if (!disposed) { setLocked(true); setError(false); setRows([]); setUpdated(undefined); }
          return;
        }
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (disposed || request.signal.aborted) throw new Error();
        if (sequence === started) commit(data);
      } catch {
        if (!disposed && sequence === started) setError(true);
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
    document.addEventListener('visibilitychange', load);
    return () => {
      disposed = true;
      active?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [onSuccess, realPayments, onDenied]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  return { rows, updated, error, locked, busy, notice, refresh, stream };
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
      <a href="/operations">Staff or registered display? Sign in to Operations</a>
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

export function Dashboard({ realPayments = false }: { realPayments?: boolean } = {}) {
  const { rows, updated, error, locked, busy, notice, refresh } = usePayments(undefined, realPayments);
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
    </svg>confetti</div>{realPayments
      ? <div className="sandbox liveMode"><b>Live</b> Real payments</div>
      : <div className="sandbox"><b>Sandbox</b> Simulated only · No real money</div>}</header>
    <div className="heading"><h1>Payments</h1><a className="counterLink" href="/operations">Operations</a><a className="counterLink" href="/pay">New payment</a><a className="counterLink" href="/screen">Counter screen</a><div className="sync">
      {updated && <small>{error ? 'Last synced' : 'Updated'} {time.format(updated)} EAT</small>}
      <button disabled={busy} onClick={() => refresh.current()}><Icon name="refresh"/>Refresh</button>
    </div></div>
    <section className="hero" aria-label={realPayments ? 'Live payment overview' : 'Simulated payment overview'}>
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
      {!matches.length && <div className="empty">{!updated ? busy ? 'Loading payments…' : 'Payments unavailable' : rows.length ? 'No matching payments. Try resetting the filters.' : realPayments ? 'No live payments yet.' : 'No simulated payments yet.'}</div>}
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

const defaultScreen: ScreenPolicy = { screenId: 'default', locked: false };
interface RegisteredDisplay { denied: () => void; signOut: () => void }
export function Counter({ realPayments = false, policy = defaultScreen, display }: { realPayments?: boolean; policy?: ScreenPolicy; display?: RegisteredDisplay } = {}) {
  // Never carry receipts or local overrides across identity or permission changes.
  return <CounterScreen key={JSON.stringify([realPayments, policy])} realPayments={realPayments} policy={policy} display={display}/>;
}

function CounterScreen({ realPayments, policy, display }: { realPayments: boolean; policy: ScreenPolicy; display?: RegisteredDisplay }) {
  const [queue, enqueue] = useState<PaymentSummary[]>([]);
  const [shown, setShown] = useState<{ id?: string; next: number; style: CelebrationStyle }>({ next: 0, style: 'pulse' });
  const [preview, previewing] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [editing, setEditing] = useState(false);
  const [now, setNow] = useState(Date.now);
  const controls = useScreenSettings(policy);
  const { settings, voice } = controls;
  const staff = settings.privacy === 'staff';
  const privateMode = settings.privacy === 'private';
  const receive = useRef((batch: PaymentSummary[]) => {
    previewing(false);
    enqueue(q => [...q, ...batch]);
  }).current;
  const { rows, updated, error, locked, busy, refresh, stream } = usePayments(receive, realPayments, display?.denied);
  // A replacement scoped snapshot may remove a reassigned payment. Suppress it
  // immediately, including in the announcement, and discard it from the queue.
  const inScope = useMemo(() => display ? new Set(rows.map(p => p.id)) : null, [rows, display?.denied]);
  useEffect(() => {
    if (inScope) enqueue(q => q.every(p => inScope.has(p.id)) ? q : q.filter(p => inScope.has(p.id)));
  }, [inScope]);
  const head = !inScope || inScope.has(queue[0]?.id) ? queue[0] : undefined;
  const current = preview && !realPayments ? sample : head;
  const stale = !!updated && now - updated.getTime() >= 15000;
  const presenting = visible && !editing && !locked;
  // Tie rotation to the first presentation of each queued confirmation, not
  // renders, settings changes, sandbox previews, or incoming batches.
  const rotating = settings.style === 'rotate';
  const nextStyle = settings.style === 'rotate' ? celebrationStyles[shown.next] : settings.style;
  if (presenting && head && shown.id !== head.id) {
    setShown({ id: head.id, style: nextStyle, next: rotating ? (shown.next + 1) % celebrationStyles.length : shown.next });
  }
  const activeStyle = current === sample ? nextStyle : current && shown.id === current.id ? shown.style : undefined;
  const audible = presenting && current === head && activeStyle ? head : undefined;
  const audio = useCounterAudio({
    id: audible?.id,
    style: settings.sound === 'auto' ? activeStyle ?? nextStyle : settings.sound,
    volume: settings.volume, muted: settings.muted, voice: voice.enabled, real: realPayments,
    amountMinor: voice.amount && !privateMode ? audible?.amountMinor : undefined,
    previewAllowed: editing && visible && !locked && !policy.locked,
  });
  const silent = settings.muted || settings.volume === 0;
  const soundStatus = silent ? 'Audio muted' : audio.state === 'unsupported' ? 'Sound effects unsupported' :
    audio.state === 'ready' ? 'Sound on' : audio.state === 'blocked' ? 'Sound blocked · click or press a key' : 'Click or press a key to enable sound';
  useEffect(() => {
    function tick() { setNow(Date.now()); setVisible(!document.hidden); }
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  useEffect(() => {
    if (!locked) return;
    setEditing(false);
    enqueue([]);
    previewing(false);
  }, [locked]);
  useEffect(() => {
    if (!current || !presenting) return;
    const timer = setTimeout(() => {
      if (document.hidden) return;
      if (current === sample) previewing(false);
      else enqueue(q => q[0] === current ? q.slice(1) : q);
    }, 7000);
    return () => clearTimeout(timer);
  }, [current, presenting]);
  // Scoped snapshots are ordered by effective time, which displays cannot see.
  const recent = useMemo(() => inScope ? rows.slice(0,4) : rows.filter(p => p.status === 'succeeded')
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0,4), [rows, inScope]);
  const fullscreen = useFullscreen();
  if (locked) return display ? null : <AccessGate/>;
  return <div className="counter" data-motion={settings.intensity} data-effect={activeStyle ?? settings.style} data-effect-active={activeStyle ? 'true' : undefined}>
    {activeStyle && <CelebrationScene key={current?.id} style={activeStyle}/>}
    <div className="ctBar">
      <div className="ctLogo"><span aria-hidden="true">✳ </span><bdi>{settings.brand}</bdi></div>
      <strong>{realPayments ? 'Live payments' : 'Sandbox · Simulated only · No real money'}</strong>
      <nav>{!policy.locked && <><a href="/">Dashboard</a><ScreenControls {...controls} audio={audio} nextRotation={celebrationStyles[shown.next]} onOpenChange={setEditing}/></>}{fullscreen}{display && <button onClick={display.signOut}>Sign out</button>}</nav>
    </div>
    <div className="ctHealth ctCounterContent">
      <div role="status" className="ctConnection" data-healthy={stream === 'Online' && !error && updated && !stale}>
        <span>Stream · {stream}</span>
        <span>{stale ? 'Stale data' : error ? 'Sync failed' : updated ? stream === 'Online' ? 'Synced' : 'Polling' : 'Loading payments…'}
          {updated && <> · Last sync <time dateTime={updated.toISOString()}>{stale && `${date.format(updated)} · `}{time.format(updated)} EAT</time></>}</span>
      </div>
      {(error || stale) && <button disabled={busy} onClick={() => refresh.current()}>Retry</button>}
      <span>{staff ? 'Staff · payer visible' : privateMode ? 'Private' : 'Shared'}</span>
      <span role="status">{soundStatus}{voice.enabled && !silent && (audio.voiceAvailable && !audio.voiceFailed ? ' · Voice on' : ' · Voice unavailable')}</span>
      {controls.temporary && <span role="status">Settings not saved on device</span>}
    </div>
    <div className="ctBody ctCounterContent">
      <div className="ctStage">
        <div className={activeStyle === 'trophy' ? 'ctSeal ctTrophySeal' : 'ctSeal'} key={current?.id}>
          {activeStyle === 'trophy' ? <TrophyArtwork/> : <Orbit paid={!!current}/>}
        </div>
        <div aria-live="polite" aria-atomic="true" className="ctMessage">
          <div key={current?.id}>
          {current ? <>
            <b>{preview && !realPayments ? 'Preview sample' : realPayments ? 'Payment successful' : 'Simulated success'}</b>
            {privateMode ? <h1>Thank you!</h1> : <h1 style={{fontSize:`min(15cqw, ${150/amount(current).length}cqw, 15vh)`}}><small>KES</small> {amount(current)}</h1>}
            <div>{methods[current.method]}{staff && <> · Ref {current.id.slice(-6)}</>}
              {'createdAt' in current && <> · Created {time.format(new Date(current.createdAt))} EAT</>}</div>
            {staff && current.payerLabel && <div className="ctPayer">From <bdi>{current.payerLabel}</bdi></div>}
          </> : <>
            <b>Counter screen</b>
            <h1>{stale ? 'Data out of date' : error ? 'Sync interrupted' : updated ? 'Waiting for payment' : 'Connecting…'}</h1>
            <div>{error || stale ? 'Checking for updates…' : realPayments ? 'Live payments appear here' : 'Simulated payments appear here'}</div>
          </>}
          </div>
        </div>
        {!current && updated && !stale && !error && settings.promo && <div className="ctPromo"><bdi>{settings.promo}</bdi></div>}
        {queue.length > 1 && <div className="ctPending">{queue.length - 1} more in queue</div>}
        {!policy.locked && <>{!realPayments && <button disabled={!!current} onClick={() => previewing(true)}><span aria-hidden="true">▷</span> Preview</button>}</>}
      </div>
      <aside>
        <h2>Recent successes</h2>
        {recent.length > 0 && <p className="ctTimes">Times shown: created · EAT</p>}
        {recent.map(p => <div className="ctRow" key={p.id}>
          <strong>{privateMode ? 'Successful' : `KES ${amount(p)}`}</strong>
          <div><Icon name={p.method}/> {methods[p.method]}{staff && <> · {p.id.slice(-6)}</>}
            <time dateTime={p.createdAt}>{date.format(new Date(p.createdAt))} · {time.format(new Date(p.createdAt))}</time></div>
          {staff && p.payerLabel && <div className="ctPayer">From <bdi>{p.payerLabel}</bdi></div>}
        </div>)}
        {updated && !recent.length && <div className="ctRow">No successful payments yet.</div>}
      </aside>
    </div>
  </div>;
}

type PayMethod = 'mpesa' | 'card';
interface InitiatePayResult { checkoutRequestID: string; method: PayMethod; paybill: string | null; accountReference: string; customerMessage: string; paymentUrl: string | null; }
interface PollPayResult { status: 'pending' | 'confirmed' | 'failed'; checkoutRequestID: string; method: PayMethod; amount: number | null; amountMinor: number | null; paybill: string | null; accountReference: string; customerMessage: string; paymentUrl: string | null; }

const DISABLED_MESSAGE = 'Real payments are not enabled on this deployment';
const safeHttpUrl = (url: string | null | undefined) => typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;

export function PayPage() {
  const config = usePayConfig();
  const realPayments = config?.realPayments === true;
  const [method, setMethod] = useState<PayMethod>('mpesa');
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<InitiatePayResult | null>(null);
  const [poll, setPoll] = useState<PollPayResult | null>(null);
  const [pollState, setPollState] = useState<'pending' | 'confirmed' | 'failed' | 'timeout' | null>(null);
  const submitAbort = useRef<AbortController | undefined>(undefined);

  // Editing any input restarts the flow: clears a previous result/error,
  // which also tears down the polling effect below.
  const restart = () => { setResult(null); setPoll(null); setPollState(null); setError(''); };
  const edit = (fn: () => void) => () => { restart(); fn(); };

  useEffect(() => () => submitAbort.current?.abort(), []);

  const checkoutId = result?.checkoutRequestID;
  useEffect(() => {
    if (!checkoutId) return;
    let stopped = false;
    let inFlight = false;
    let current: AbortController | undefined;
    const startedAt = Date.now();
    const tick = async () => {
      if (stopped || inFlight) return;
      if (Date.now() - startedAt > 180000) { stopped = true; setPollState('timeout'); return; }
      inFlight = true;
      current = new AbortController();
      const timeout = window.setTimeout(() => current?.abort(), 9000);
      try {
        const response = await fetch(`/api/pay/${encodeURIComponent(checkoutId)}`, { signal: current.signal, cache: 'no-store' });
        if (!response.ok || stopped) return;
        const data = await response.json() as PollPayResult;
        if (stopped || current.signal.aborted) return;
        setPoll(data);
        if (data.status === 'confirmed' || data.status === 'failed') { stopped = true; setPollState(data.status); }
        else setPollState('pending');
      } catch { /* transient poll failures retry on the next tick */ } finally {
        clearTimeout(timeout);
        inFlight = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 2500);
    return () => { stopped = true; clearInterval(timer); current?.abort(); };
  }, [checkoutId]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting || !realPayments) return;
    restart();
    const amountKes = Number(amount);
    if (!Number.isSafeInteger(amountKes) || amountKes < 1 || amountKes > 150000) {
      setError('Enter a whole-KES amount between 1 and 150000.');
      return;
    }
    if (method === 'mpesa' && !phone.trim()) { setError('Enter your M-Pesa phone number.'); return; }
    if (method === 'card' && !email.trim()) { setError('Enter your email address for card payment.'); return; }
    setSubmitting(true);
    const request = submitAbort.current = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), 15000);
    try {
      const response = await fetch('/api/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(method === 'mpesa' ? { method, amount: amountKes, phone: phone.trim() } : { method, amount: amountKes, email: email.trim() }),
        signal: request.signal,
        cache: 'no-store',
      });
      const data = await response.json().catch(() => null) as ({ error?: string; message?: string; retryAfterSeconds?: number } & Partial<InitiatePayResult>) | null;
      if (request.signal.aborted) return;
      if (response.status === 429) {
        const retry = data?.retryAfterSeconds ?? Number(response.headers.get('Retry-After'));
        setError(retry > 0 ? `Too many payment attempts. Try again shortly. Please wait ${retry} seconds.` : 'Too many payment attempts. Try again shortly.');
        return;
      }
      if (response.status === 404 || data?.error === 'real-payments-disabled') { setError(DISABLED_MESSAGE); return; }
      if (response.status === 400) { setError(data?.message || 'Please check your payment details and try again.'); return; }
      if (!response.ok || !data?.checkoutRequestID) throw new Error();
      setResult({
        checkoutRequestID: data.checkoutRequestID,
        method: data.method === 'card' ? 'card' : 'mpesa',
        paybill: data.paybill ?? null,
        accountReference: data.accountReference ?? data.checkoutRequestID,
        customerMessage: data.customerMessage ?? 'Complete your payment to finish.',
        paymentUrl: data.paymentUrl ?? null,
      });
      setPoll(null);
      setPollState('pending');
    } catch {
      if (!request.signal.aborted) setError('Payment could not be started. Please try again.');
    } finally {
      clearTimeout(timeout);
      if (!request.signal.aborted) setSubmitting(false);
    }
  }

  const checkoutUrl = safeHttpUrl(poll?.paymentUrl ?? result?.paymentUrl);
  const displayAmount = poll?.amount != null ? money.format(poll.amount) : Number.isFinite(Number(amount)) && amount ? money.format(Number(amount)) : null;
  const reference = poll?.accountReference || result?.accountReference || result?.checkoutRequestID;

  return <main className="payPage">
    <header><div className="brand"><svg width="34" height="34" viewBox="-17 -17 34 34" aria-hidden="true">
      {Array.from({ length: 10 }, (_, i) => <rect key={i} x="-2.2" y="-16" width="4.4" height="11" rx="2" transform={`rotate(${36*i})`} fill={i % 3 ? 'currentColor' : '#d79c35'} />)}
    </svg>confetti</div><nav className="payLinks"><a href="/">Dashboard</a><a href="/screen">Counter screen</a></nav></header>

    <section className="payCard" aria-label="Make a payment">
      <h1>Make a payment</h1>
      {config?.merchant && <p className="payMerchant">Paying {config.merchant}</p>}
      {!config && <p className="payNotice" role="status">Loading payment options…</p>}
      {config && !realPayments && <p className="payNotice" role="alert">{DISABLED_MESSAGE}</p>}

      {result && pollState !== null ? <div className="payStatus" role="status">
        {pollState === 'confirmed' && <>
          <h2>Payment confirmed</h2>
          {displayAmount && <p className="payConfirmedAmount">KES {displayAmount}</p>}
          <p>{methods[poll?.method ?? result.method]} · Reference {reference}</p>
        </>}
        {pollState === 'failed' && <>
          <h2>Payment not completed</h2>
          <p>This payment was not confirmed. Please try again, or contact the merchant if you need help.</p>
          <button type="button" className="payPrimary" onClick={restart}>Try again</button>
        </>}
        {pollState === 'timeout' && <>
          <h2>Still waiting for confirmation</h2>
          <p>We could not confirm this payment yet. Please check with the merchant, and keep your reference: {reference}.</p>
          <button type="button" className="payPrimary" onClick={restart}>Start a new payment</button>
        </>}
        {pollState === 'pending' && <>
          <h2>Waiting for payment confirmation…</h2>
          <p>{poll?.customerMessage || result.customerMessage}</p>
          {result.method === 'mpesa' && (result.paybill || result.accountReference) && <p className="payManual">
            {result.paybill && <>Paybill: <strong>{result.paybill}</strong></>}
            {result.paybill && result.accountReference && <> · </>}
            <>Account reference: <strong>{result.accountReference}</strong></>
          </p>}
          {reference && <p>Reference: {reference}</p>}
          {checkoutUrl && <p><a className="payCheckoutBtn" href={checkoutUrl} target="_blank" rel="noopener noreferrer">Open card checkout</a></p>}
        </>}
      </div> : <form onSubmit={submit}>
        <fieldset disabled={!realPayments || submitting}>
          <legend>Payment method</legend>
          <div className="payToggle" role="group" aria-label="Payment method">
            <button type="button" aria-pressed={method === 'mpesa'} className={method === 'mpesa' ? 'active' : ''} onClick={edit(() => setMethod('mpesa'))}>M-PESA</button>
            <button type="button" aria-pressed={method === 'card'} className={method === 'card' ? 'active' : ''} onClick={edit(() => setMethod('card'))}>Card</button>
          </div>
          <label className="payField">Amount (KES)
            <input type="number" step={1} min={1} max={150000} inputMode="numeric" placeholder="e.g. 500" value={amount} onChange={e => edit(() => setAmount(e.target.value))()} />
          </label>
          {method === 'mpesa'
            ? <label className="payField">M-PESA phone number
                <input type="tel" inputMode="tel" autoComplete="tel" placeholder="07…" value={phone} onChange={e => edit(() => setPhone(e.target.value))()} />
              </label>
            : <label className="payField">Email address
                <input type="email" inputMode="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={e => edit(() => setEmail(e.target.value))()} />
              </label>}
          {error && <div role="alert" className="payError">{error}</div>}
          <button type="submit" className="payPrimary" disabled={!realPayments || submitting}>{submitting ? 'Starting payment…' : 'Pay now'}</button>
        </fieldset>
      </form>}
      {result && pollState === 'pending' && <p className="payHint">Keep this page open while payment is confirmed.</p>}
    </section>
  </main>;
}
