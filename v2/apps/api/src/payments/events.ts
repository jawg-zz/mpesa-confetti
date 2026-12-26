import { Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { PaymentSummary } from '@confetti/contracts';
import { finalize, interval, map, merge, ReplaySubject, Subject, takeUntil, type Observable } from 'rxjs';

/** Effective SSE client cap: CONFETTI_V2_SSE_MAX_CLIENTS (default 64, clamped 1..1000). */
export function sseMaxClients(value: string | undefined = process.env.CONFETTI_V2_SSE_MAX_CLIENTS): number {
  if (!value || !value.trim()) return 64;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 64;
  return Math.min(1000, Math.max(1, Math.trunc(parsed)));
}

/** Process-local notification stream. The payment API remains the source of truth. */
@Injectable()
export class PaymentEvents implements OnModuleDestroy {
  private readonly updates = new Subject<MessageEvent>();
  // Replay(1) so a stream subscribed after shutdown also completes immediately,
  // rather than lingering on the heartbeat interval below.
  private readonly destroyed = new ReplaySubject<void>(1);
  private activeClients = 0;

  publish(payment: PaymentSummary) {
    this.updates.next({ type: 'payment', data: payment });
  }

  stream(): Observable<MessageEvent> {
    // Reserve capacity synchronously, before any subscription exists.
    if (this.activeClients >= sseMaxClients()) {
      throw new ServiceUnavailableException({ error: 'sse-capacity' });
    }
    this.activeClients += 1;
    return merge(
      this.updates.asObservable(),
      interval(15000).pipe(map(() => ({ type: 'ping', data: 'keepalive' }))),
    ).pipe(
      takeUntil(this.destroyed),
      finalize(() => { this.activeClients = Math.max(0, this.activeClients - 1); }),
    );
  }

  onModuleDestroy() {
    this.destroyed.next();
    this.destroyed.complete();
    this.updates.complete();
  }
}
