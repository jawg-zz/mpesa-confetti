import { useEffect, useState, type FormEvent } from 'react';
import { businessName, Loading, MerchantOptions, problem, request, stamp, useRead, type Actor, type Business } from './operationsApi';
import { Summary, type Report } from './reports';

interface Account extends Actor { revokedAt: string | null }
interface Issued { id: string; code: string }

export function Accounts({ actor }: { actor: Actor }) {
  const list = useRead<Account[]>('/accounts');
  const [role, setRole] = useState('cashier');
  const [issued, show] = useState<(Issued & { name: string })>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, announce] = useState('');
  useEffect(() => {
    if (!issued) return;
    const timer = window.setTimeout(() => show(undefined), 15 * 60000);
    return () => clearTimeout(timer);
  }, [issued]);
  async function change(path: string, name: string, body: object = {}) {
    if (busy) return;
    setBusy(true); setError(''); announce(''); show(undefined);
    try {
      const result = await request<Issued | { ok: true }>(path, body);
      if ('code' in result) show({ ...result, name });
      else announce(`Access revoked for ${name}.`);
      list.reload();
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const name = String(values.get('name')).trim();
    if (!name) return setError('Enter a name.');
    if (role === 'owner' && !window.confirm('Grant full owner access to all businesses and accounts?')) return;
    void change('/accounts', name, { name, role, business: role === 'owner' ? null : values.get('business') });
  }
  function update(a: Account, action: 'code'|'revoke') {
    const message = action === 'revoke' ? 'Revoke this account permanently? Any open cashier shift will close.' : 'Invalidate the existing code and session, and issue a new code?';
    if (window.confirm(`${a.name} · ${a.role}\n${message}`)) void change(`/accounts/${encodeURIComponent(a.id)}/${action}`, a.name);
  }
  return <>
    <section className="opBox"><h2>Register staff or display</h2>
      <p>Each account has one session. Register a separate display for each counter.</p>
      <form onSubmit={create} autoComplete="off">
        <label>Name<input name="name" required maxLength={80}/></label>
        <label>Role<select aria-label="Role" value={role} onChange={e => setRole(e.target.value)}>
          <option value="cashier">Cashier</option><option value="manager">Manager</option><option value="screen">Display</option><option value="owner">Owner</option>
        </select></label>
        {role !== 'owner' && <label>Business<select aria-label="Business" name="business" required defaultValue=""><option disabled value="">Choose business</option><MerchantOptions/></select></label>}
        <button className="opPrimary" disabled={busy || !!issued}>Register</button>
      </form>
      {error && <div role="alert">{error}</div>}{notice && <p role="status">{notice}</p>}
      {issued && <div className="opCode opNoPrint"><h3>One-time code · {issued.name}</h3>
        <p>Share privately. Enter at /operations within 15 minutes. This code cannot be retrieved later.</p>
        <code>{issued.code}</code><button onClick={() => show(undefined)}>Hide code</button></div>}
    </section>
    <section className="opBox"><div className="opLine"><h2>People & displays</h2><button disabled={busy} onClick={list.reload}>Refresh</button></div>
      {!list.data ? <Loading {...list}/> : list.data.map(a => <div key={a.id} className="opRecord">
        <div><b>{a.name}{a.id === actor.id && ' · You'}</b><small>{a.role} · {a.role === 'owner' ? 'All businesses' : businessName(a.business)}</small><small>{a.id}</small></div>
        {a.revokedAt ? <span>Revoked {stamp(a.revokedAt)}</span> : a.id !== actor.id && <>
          <button disabled={busy || !!issued} onClick={() => update(a,'code')}>New code</button>
          <button className="opDanger" disabled={busy || !!issued} onClick={() => update(a,'revoke')}>Revoke</button></>}
      </div>)}
    </section>
  </>;
}

interface Shift { id: string; accountId: string; business: Business; openedAt: string; closedAt: string | null; report: Report | null }
export function Shifts({ actor }: { actor: Actor }) {
  const list = useRead<Shift[]>('/shifts');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState('');
  const open = list.data?.some(shift => !shift.closedAt);
  async function change() {
    if (busy || (open && !window.confirm('Close your shift and record the business activity snapshot?'))) return;
    setBusy(true); setError('');
    try {
      const result = await request<Shift>(`/shifts/${open ? 'close' : 'open'}`, {});
      setChanged(result.id); list.reload();
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  return <section className="opBox"><div className="opLine"><h2>{actor.role === 'cashier' ? 'My shifts' : 'Shift history'}</h2>
    <button disabled={busy} onClick={list.reload}>Refresh</button>
    {actor.role === 'cashier' && list.data && <button className="opPrimary" disabled={busy} onClick={change}>{open ? 'Close shift' : 'Open shift'}</button>}
    </div><p>Latest 100 shifts. Closing figures use effective payment time for the whole business during the shift, not individual cashier sales.</p>
    {error && <div role="alert">{error}</div>}
    {!list.data ? <Loading {...list}/> : !list.data.length ? <p>No shifts yet.</p> : list.data.map(s => <div key={s.id} className="opShift">
      <b>{businessName(s.business)} · {stamp(s.openedAt)} → {s.closedAt ? stamp(s.closedAt) : 'Open'}</b>
      <small>Cashier · {s.accountId}</small>
      {s.report && <details open={s.id === changed}><summary>Closing snapshot</summary><Summary data={s.report}/></details>}
    </div>)}
  </section>;
}

interface Entry { at: string; actorId: string | null; action: string; target: string | null; detail: Record<string, unknown> }
export function Audit() {
  const list = useRead<Entry[]>('/audit');
  return <section className="opBox"><div className="opLine"><h2>Latest 100 actions</h2><button onClick={list.reload}>Refresh</button></div>
    {!list.data ? <Loading {...list}/> : !list.data.length ? <p>No entries.</p> : list.data.map((e,i) => <div className="opRecord" key={i}>
      <div><b>{e.action} · {stamp(e.at)}</b><small>Actor: {e.actorId || '—'} · Target: {e.target || '—'}</small>
        {e.detail && Object.keys(e.detail).length > 0 && <small>{JSON.stringify(e.detail)}</small>}</div>
    </div>)}
  </section>;
}
