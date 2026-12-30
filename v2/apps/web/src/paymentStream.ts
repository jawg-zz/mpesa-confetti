import { useEffect, useState, type MutableRefObject } from 'react';

type Stream = 'Connecting' | 'Online' | 'Reconnecting' | 'Offline' | 'Unavailable';

// Legacy payment events invalidate the list; operations sends complete scoped
// snapshots. Reconcile both on every open, including native retries.
export function usePaymentStream(refresh: MutableRefObject<() => void>, locked: boolean, realPayments: boolean, snapshot?: MutableRefObject<(json: string) => void>) {
  const [state, setState] = useState<Stream>('Connecting');
  useEffect(() => {
    if (locked) return;
    if (typeof EventSource === 'undefined') { setState('Unavailable'); return; }
    let source: EventSource | undefined;
    let timer: number;
    function close() {
      clearTimeout(timer);
      source?.close();
      source = undefined;
    }
    function offline() {
      close();
      setState('Offline');
    }
    function retry() {
      close();
      setState('Reconnecting');
      timer = window.setTimeout(connect, 5000);
    }
    function watch() {
      // Server pings every 15s. Half-open connections may never fire error.
      clearTimeout(timer);
      timer = window.setTimeout(retry, 40000);
    }
    function connect() {
      close();
      if (!navigator.onLine) return offline();
      try {
        const current = source = new EventSource(snapshot ? '/api/operations/events' : '/api/payments/events');
        watch();
        function alive() {
          if (source !== current) return;
          watch();
          setState('Online');
        }
        function resync() {
          if (source !== current) return;
          alive();
          refresh.current();
        }
        current.addEventListener('open', resync);
        if (snapshot) current.onmessage = event => {
          if (source !== current) return;
          alive();
          snapshot.current(event.data);
        };
        else current.addEventListener('payment', resync);
        current.addEventListener('ping', alive);
        current.onerror = () => {
          if (source !== current) return;
          if (!navigator.onLine) return offline();
          if (snapshot) window.dispatchEvent(new Event('operations-recheck'));
          if (current.readyState === EventSource.CLOSED) return retry();
          setState('Reconnecting'); // native EventSource retry, watchdog still armed
        };
      } catch { retry(); }
    }
    function online() {
      setState('Reconnecting');
      connect();
      refresh.current();
    }
    setState('Connecting');
    connect();
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => {
      close();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, [refresh, locked, realPayments, snapshot]);
  return state;
}
