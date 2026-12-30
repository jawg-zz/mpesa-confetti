import { useEffect, useRef, useState, type FormEvent } from 'react';
import { businessName, kes, Loading, MerchantOptions, methodName, problem, request, stamp, today, useRead, type Actor, type Business } from './operationsApi';
import { ReportView } from './reports';

interface Payment {
  id: string; business: Business | null; createdAt: string; effectiveAt: string; method: string; status: 'succeeded'|'pending'|'failed';
  amountMinor: number; payerLabel: string | null; providerReference: string | null; providerTransaction: string | null;
}
const empty = { from: '', to: '', status: '', method: '', customer: '', ref: '' };
const pageSize = 25;

export function Ledger({ actor, reporting }: { actor: Actor; reporting: boolean }) {
  const [business, setBusiness] = useState('');
  const [draft, edit] = useState(empty);
  const [filters, setFilters] = useState(empty);
  const [revision, refresh] = useState(0);
  const owner = actor.role === 'owner';
  const params = new URLSearchParams();
  if (owner && business) params.set('business', business);
  for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
  const dirty = Object.keys(empty).some(k => draft[k as keyof typeof empty] !== filters[k as keyof typeof empty]);
  const invalid = !!draft.from && !!draft.to && draft.from > draft.to;
  function apply(next: typeof empty) {
    edit(next); setFilters(next); refresh(n => n + 1);
  }
  const scope = owner ? business === 'unassigned' ? 'Unassigned' : business ? businessName(business as Business) : 'All businesses' : businessName(actor.business);
  return <>
    <section className="opBox opFilters" aria-label="Payment filters">
      <div className="opLine">
        {owner ? <label>Business<select aria-label="Business" value={business} onChange={e => setBusiness(e.target.value)}>
          <option value="">All businesses</option><MerchantOptions/><option value="unassigned">Unassigned</option>
        </select></label> : <h2>{scope}</h2>}
        {owner && <button onClick={() => { setBusiness('unassigned'); apply(empty); }}>Review unassigned</button>}
        <button onClick={() => { const day = today(); apply({ ...empty, from: day, to: day }); }}>Today · EAT</button>
      </div>
      <form onSubmit={e => { e.preventDefault(); if (!invalid) apply(draft); }} autoComplete="off">
        <label>Payment ID, reference or transaction ID<input type="search" value={draft.ref} maxLength={256} onChange={e => edit({ ...draft, ref: e.target.value })}/></label>
        <label>Customer<input type="search" value={draft.customer} maxLength={100} onChange={e => edit({ ...draft, customer: e.target.value })}/></label>
        <label>From<input type="date" value={draft.from} onChange={e => edit({ ...draft, from: e.target.value })}/></label>
        <label>Through<input type="date" value={draft.to} onChange={e => edit({ ...draft, to: e.target.value })}/></label>
        <label>Method<select aria-label="Method" value={draft.method} onChange={e => edit({ ...draft, method: e.target.value })}><option value="">All</option><option value="mpesa">M-PESA</option><option value="card">Card</option></select></label>
        <label>Status<select aria-label="Status" value={draft.status} onChange={e => edit({ ...draft, status: e.target.value })}><option value="">All</option><option value="succeeded">Succeeded</option><option value="pending">Pending</option><option value="failed">Failed</option></select></label>
        <button className="opPrimary" disabled={invalid}>Apply</button><button type="button" onClick={() => apply(empty)}>Reset</button>
      </form>
      {dirty && <p role="status">{invalid ? 'End date must not precede start date.' : 'Apply changes to update results.'}</p>}
    </section>
    {reporting ? <ReportView key={params.toString()} scope={scope} filters={filters} query={params.toString()} revision={revision} dirty={dirty}
      daily={day => apply({ ...empty, from: day, to: day })}/> :
      <Payments key={params.toString()} query={params.toString()} revision={revision} owner={owner} scope={scope}/>}
  </>;
}

function Payments({ query, revision, owner, scope }: { query: string; revision: number; owner: boolean; scope: string }) {
  const [offset, page] = useState(0);
  const [detail, select] = useState('');
  const [notice, announce] = useState('');
  const params = new URLSearchParams(query);
  params.set('limit', String(pageSize + 1)); params.set('offset', String(offset));
  const list = useRead<Payment[]>(`/payments?${params}`, revision);
  return <section className="opBox">
    <div className="opLine"><h2>{scope}</h2><button onClick={list.reload}>Refresh</button></div>
    {notice && <p role="status">{notice}</p>}
    {!list.data ? <Loading {...list}/> : <>
      <p>Newest first by effective time. Successes use settlement, then first confirmation, then creation time. Other payments use creation time.</p>
      {!list.data.length && <p>No matching payments.</p>}
      {list.data.slice(0, pageSize).map(p => <button className="opPayment" key={p.id} onClick={() => select(p.id)}>
        <span><b>{p.providerTransaction || p.providerReference || p.id}</b><small>{p.payerLabel || 'No payer label'}</small></span>
        <span>{businessName(p.business)}<small>{methodName(p.method)} · {stamp(p.effectiveAt)}</small></span>
        <span className={`pill ${p.status}`}>{p.status}</span><strong>{kes(p.amountMinor)}</strong><span aria-hidden="true">›</span>
      </button>)}
      <div className="opLine opPager"><small>Page {offset / pageSize + 1}</small>
        <button disabled={!offset} onClick={() => page(offset - pageSize)}>Previous</button>
        <button disabled={list.data.length <= pageSize || offset >= 10000} onClick={() => page(offset + pageSize)}>Next</button>
      </div>
      {offset === 10000 && list.data.length > pageSize && <p>Narrow filters for more results.</p>}
    </>}
    {detail && <Verification id={detail} owner={owner} close={() => select('')} assigned={() => {
      select(''); announce('Assignment saved.'); list.reload();
    }}/>}
  </section>;
}

function Verification({ id, owner, close, assigned }: { id: string; owner: boolean; close: () => void; assigned: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const path = `/payments/${encodeURIComponent(id)}`;
  const { data: p, ...state } = useRead<Payment>(path);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const business = String(form.get('business')) || null;
    const reason = String(form.get('reason')).trim();
    if (!reason || business === p?.business) return setError('Select a different assignment and enter a reason.');
    if (busy || !window.confirm('Change which business can see this payment?')) return;
    setBusy(true); setError('');
    try { await request(`${path}/assign`, { business, reason }); assigned(); }
    catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="opDialog" aria-labelledby="opVerify" onCancel={e => { if (busy) e.preventDefault(); }} onClose={close}>
    <div className="opLine opNoPrint"><h2 id="opVerify">Verify payment</h2><button disabled={busy} onClick={close}>Close</button></div>
    {!p ? <Loading {...state}/> : <>
      <div className="opReceipt">
        <h2>{p.status === 'succeeded' ? 'Payment receipt' : 'Payment details'}</h2>
        <p>{businessName(p.business)}</p><strong>{kes(p.amountMinor)}</strong><span className={`pill ${p.status}`}>{p.status}</span>
        <dl><dt>Payment ID</dt><dd>{p.id}</dd><dt>Transaction ID</dt><dd>{p.providerTransaction || 'Not available'}</dd><dt>Provider reference</dt><dd>{p.providerReference || 'Not available'}</dd>
          <dt>Effective</dt><dd>{stamp(p.effectiveAt)} EAT</dd><dt>Created</dt><dd>{stamp(p.createdAt)} EAT</dd><dt>Method</dt><dd>{methodName(p.method)}</dd>
          <dt>Customer</dt><dd>{p.payerLabel || 'Not provided'}</dd></dl>
      </div>
      <div className="opLine opNoPrint"><button disabled={busy} onClick={state.reload}>Verify again</button>
        {p.status === 'succeeded' && <button className="opPrimary" onClick={() => window.print()}>Print receipt</button>}</div>
      {owner && <details className="opNoPrint" open={!p.business}><summary>Change business assignment</summary>
        <form onSubmit={assign}><label>Assign to<select aria-label="Assign to" name="business" defaultValue={p.business ?? ''}><option value="">Unassigned</option><MerchantOptions/></select></label>
          <label>Reason<input name="reason" required maxLength={250}/></label><button disabled={busy}>Save assignment</button></form>
        {error && <div role="alert">{error}</div>}</details>}
    </>}
  </dialog>;
}
