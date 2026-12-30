import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Counter } from './ui';
import { businessName, merchants, OpsError, problem, request, type Actor } from './operationsApi';
import { Ledger } from './ledger';
import { Accounts, Audit, Shifts } from './staff';

function Login({ signedIn }: { signedIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const code = String(new FormData(event.currentTarget).get('code')).trim();
    event.currentTarget.reset();
    setBusy(true);
    setError('');
    try { await request('/login', { code }); signedIn(); }
    catch (e) { setError(e instanceof OpsError && e.status === 401 ? 'Code invalid or already used. Ask the owner for a new code.' : problem(e)); }
    finally { setBusy(false); }
  }
  return <form onSubmit={submit} className="accessGate" autoComplete="off">
    <div className="brand">✳ confetti</div><h1>Operations</h1>
    <p>Staff and registered displays only. Use the one-time code issued for this device.</p>
    <label>Code<input name="code" type="password" autoComplete="one-time-code" required maxLength={128}/></label>
    {error && <div role="alert">{error}</div>}<button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
  </form>;
}

export function Operations() {
  const [actor, setActor] = useState<Actor>();
  const [phase, setPhase] = useState<'checking'|'login'|'active'|'failed'|'leaving'|'logoutFailed'>('checking');
  const [error, setError] = useState('');
  const expire = useCallback(() => { setActor(undefined); setPhase('login'); }, []);
  useEffect(() => {
    if (phase !== 'checking' && phase !== 'active') return;
    const controller = new AbortController();
    let busy = false;
    async function check() {
      if (busy) return;
      busy = true;
      try {
        const next = await request<Actor>('/me', undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (!next?.id || !next.name || !['owner','manager','cashier','screen'].includes(next.role) ||
          (next.role === 'owner' ? next.business !== null : !next.business || !Object.hasOwn(merchants, next.business))) throw new OpsError(0);
        if (actor && (actor.id !== next.id || actor.role !== next.role || actor.business !== next.business)) {
          setActor(undefined); setError('Session changed. Reload on the intended device.'); setPhase('failed'); return;
        }
        setActor(next); setPhase('active');
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof OpsError && e.status === 401) return expire();
        if (actor?.role === 'screen' && !(e instanceof OpsError)) return; // counter shows offline/stale
        setActor(undefined); setError(problem(e)); setPhase('failed');
      } finally { busy = false; }
    }
    if (phase === 'checking') void check();
    const timer = window.setInterval(check, 15000);
    const visible = () => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('operations-expired', expire);
    window.addEventListener('operations-recheck', check);
    return () => {
      controller.abort(); clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('operations-expired', expire);
      window.removeEventListener('operations-recheck', check);
    };
  }, [phase, actor, expire]);
  async function logout() {
    if (phase !== 'logoutFailed' && !window.confirm('Sign out? You will need a new one-time code to return.')) return;
    setActor(undefined); setPhase('leaving');
    try { await request('/logout', {}); expire(); }
    catch (e) {
      if (e instanceof OpsError && e.status === 401) return expire();
      setError('Sign-out not confirmed. Keep this device secure and retry.'); setPhase('logoutFailed');
    }
  }
  if (phase === 'active' && actor) {
    if (actor.role === 'screen') return <Counter realPayments policy={{ screenId: actor.id, locked: true,
      defaults: { brand: businessName(actor.business), privacy: 'shared', promo: '' } }} display={{ denied: expire, signOut: logout }}/>;
    return <Workspace actor={actor} signOut={logout}/>;
  }
  return <main className="accessGateWrap">{phase === 'login' ? <Login signedIn={() => setPhase('checking')}/> :
    <div className="accessGate"><h1>Operations</h1>{phase === 'failed' || phase === 'logoutFailed'
      ? <><div role="alert">{error}</div><button onClick={phase === 'logoutFailed' ? logout : () => setPhase('checking')}>Retry</button></>
      : <p role="status">{phase === 'leaving' ? 'Signing out…' : 'Checking access…'}</p>}</div>}</main>;
}

function Workspace({ actor, signOut }: { actor: Actor; signOut: () => void }) {
  const [tab, select] = useState('Payments');
  const owner = actor.role === 'owner';
  const tabs = ['Payments', ...(actor.role !== 'cashier' ? ['Reports'] : []), 'Shifts', ...(owner ? ['Access', 'Audit'] : [])];
  return <main className="ops">
    <header><div className="brand">✳ confetti</div><div className="opIdentity"><b>{actor.name}</b><small>{actor.role} · {owner ? 'All businesses' : businessName(actor.business)}</small></div><button onClick={signOut}>Sign out</button></header>
    <div className="opLine"><h1>Operations</h1><small>Live payments · Nairobi time (EAT)</small></div>
    <nav aria-label="Operations">{tabs.map(t => <button key={t} aria-current={t === tab ? 'page' : undefined} onClick={() => select(t)}>{t}</button>)}</nav>
    {(tab === 'Payments' || tab === 'Reports') && <Ledger actor={actor} reporting={tab === 'Reports'}/>}
    {tab === 'Shifts' && <Shifts actor={actor}/>}
    {tab === 'Access' && owner && <Accounts actor={actor}/>}
    {tab === 'Audit' && owner && <Audit/>}
  </main>;
}
