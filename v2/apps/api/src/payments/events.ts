import { Injectable } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { PaymentSummary } from '@confetti/contracts';
import { interval, map, merge, Subject, type Observable } from 'rxjs';

/** Process-local notification stream. The payment API remains the source of truth. */
@Injectable()
export class PaymentEvents {
  private readonly updates = new Subject<MessageEvent>();

  publish(payment: PaymentSummary) {
    this.updates.next({ type: 'payment', data: payment });
  }

  stream(): Observable<MessageEvent> {
    return merge(
      this.updates.asObservable(),
      interval(15000).pipe(map(() => ({ type: 'ping', data: 'keepalive' }))),
    );
  }
}
