import React from 'react';
import { createRoot } from 'react-dom/client';
import { Dashboard, Counter, PayPage, usePayConfig } from './ui';
import './style.css';
import './counter.css';
import { Operations } from './operations';
import './operations.css';

function App() {
  if (['/operations', '/operations/'].includes(location.pathname)) return <Operations />;
  return <PaymentApp />;
}

function PaymentApp() {
  const config = usePayConfig();
  const realPayments = config?.realPayments === true;
  if (['/pay', '/pay/'].includes(location.pathname)) return <PayPage />;
  if (['/screen', '/screen/'].includes(location.pathname)) {
    if (!config) return <main className="accessGateWrap"><div className="accessGate"><h1>Counter screen</h1>
      <p role="status">Waiting for payment mode. If this persists, reload to retry.</p>
      <button onClick={() => location.reload()}>Reload</button></div></main>;
    return <Counter realPayments={realPayments} />;
  }
  return <Dashboard realPayments={realPayments} />;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
