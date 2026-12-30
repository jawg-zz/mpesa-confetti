import { useEffect, useRef, useState } from 'react';
import { businessName, kes, Loading, methodName, problem, request, today, useRead, type Business } from './operationsApi';

type Group = { count: number; totalMinor: number };
export interface Report extends Group {
  succeeded: number; pending: number; failed: number;
  trend: (Group & { date: string })[];
  methods: (Group & { method: string })[];
  businesses: (Group & { business: Business | null })[];
}

export function Summary({ data }: { data: Report }) {
  return <div className="opTotals"><div><span>Successful volume</span><strong>{kes(data.totalMinor)}</strong></div>
    <div><span>Payments</span><b>{data.count}</b></div><div><span>Succeeded</span><b>{data.succeeded}</b></div>
    <div><span>Pending</span><b>{data.pending}</b></div><div><span>Failed</span><b>{data.failed}</b></div>
  </div>;
}

function Breakdown({ title, rows }: { title: string; rows: (Group & { label: string })[] }) {
  const max = rows.reduce((n, row) => Math.max(n, row.totalMinor), 1);
  return <section className="opBox"><h2>{title}</h2>
    {rows.length ? <div className="opChart">{rows.map(row => <div key={row.label}>
      <span>{row.label}</span><small>{row.count} total</small><b>{kes(row.totalMinor)}</b>
      <progress aria-label={`${row.label} successful volume relative to peak`} max={max} value={row.totalMinor}/>
    </div>)}</div> : <p>No matching activity.</p>}
  </section>;
}

interface ReportProps {
  query: string; scope: string; filters: Record<string, string>; daily: (day: string) => void;
  revision: number; dirty: boolean;
}
export function ReportView({ query, scope, filters, daily, revision, dirty }: ReportProps) {
  const { data, ...state } = useRead<Report>(`/report?${query}`, revision);
  const [day, setDay] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  async function download() {
    if (busy) return;
    const controller = active.current = new AbortController();
    setBusy(true); setError('');
    try {
      const blob = await request<Blob>(`/export.csv?${query}`, undefined, controller.signal);
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob); link.download = `payments-${today()}.csv`;
      link.click(); window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  const close = filters.from && filters.from === filters.to && !filters.customer && !filters.ref && !filters.method && !filters.status;
  return <>
    <section className="opBox opNoPrint">
      <div className="opLine"><h2>Daily close</h2><label>Nairobi day<input type="date" max={today()} value={day} onChange={e => setDay(e.target.value)}/></label>
        <button disabled={!day || day > today()} onClick={() => daily(day)}>View day</button></div>
      <p>All methods and statuses for the selected scope. This replaces the search filters. It does not lock the books.</p>
    </section>
    <section className="opReport">
      <div className="opLine"><h2>{scope} · {close ? `Daily close ${filters.from}` : 'Report'}</h2>
        <button onClick={state.reload}>Refresh</button>
        <button disabled={dirty || busy || !data} onClick={download}>{busy ? 'Preparing…' : 'Export CSV'}</button>
        {close && data && <button disabled={dirty} onClick={() => window.print()}>Print summary</button>}
      </div>
      {error && <div role="alert">{error}</div>}
      <p>Effective date · Africa/Nairobi. Successes use settlement, then first confirmation, then creation time. Other payments use creation time. Counts include all matches; money includes successes only.{close && filters.from === today() && ' Today is still in progress.'}</p>
      {!data ? <Loading {...state}/> : <>
        <Summary data={data}/>
        <div className="opColumns">
          <Breakdown title="By business" rows={data.businesses.map(g => ({ ...g, label: businessName(g.business) }))}/>
          <Breakdown title="By method" rows={data.methods.map(g => ({ ...g, label: methodName(g.method) }))}/>
        </div>
        <Breakdown title="Daily trend · active days" rows={data.trend.map(g => ({ ...g, label: g.date }))}/>
      </>}
    </section>
  </>;
}
