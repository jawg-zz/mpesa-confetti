import React from 'react';
import { createRoot } from 'react-dom/client';
import { Dashboard, Counter, PayPage, usePayConfig } from './ui';
import './style.css';
import './counter.css';

function App() {
  const config = usePayConfig();
  const realPayments = config?.realPayments === true;
  if (['/pay', '/pay/'].includes(location.pathname)) return <PayPage />;
  if (['/screen', '/screen/'].includes(location.pathname)) return <Counter realPayments={realPayments} />;
  return <Dashboard realPayments={realPayments} />;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
