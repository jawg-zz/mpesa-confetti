import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { PaymentSummary } from '@confetti/contracts';
import { interval, map, merge, ReplaySubject, Subject, takeUntil, type Observable } from 'rxjs';

/** Process-local notification stream. The payment API remains the source of truth. */
@Injectable()
export class PaymentEvents implements OnModuleDestroy {
  private readonly updates = new Subject<MessageEvent>();
  // Replay(1) so a stream subscribed after shutdown also completes immediately,
  // rather than lingering on the heartbeat interval below.
  private readonly destroyed = new ReplaySubject<void>(1);

  publish(payment: PaymentSummary) {
    this.updates.next({ type: 'payment', data: payment });
  }

  stream(): Observable<MessageEvent> {
    return merge(
      this.updates.asObservable(),
      interval(15000).pipe(map(() => ({ type: 'ping', data: 'keepalive' }))),
    ).pipe(takeUntil(this.destroyed));
  }

  onModuleDestroy() {
    this.destroyed.next();
    this.destroyed.complete();
    this.updates.complete();
  }
}
