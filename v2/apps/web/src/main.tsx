import React from 'react';
import { createRoot } from 'react-dom/client';
import { Dashboard, Counter } from './ui';
import './style.css';
import './counter.css';
createRoot(document.getElementById('root')!).render(<React.StrictMode>{['/screen','/screen/'].includes(location.pathname) ? <Counter /> : <Dashboard />}</React.StrictMode>);
