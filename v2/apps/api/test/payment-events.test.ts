import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PaymentSummary } from '@confetti/contracts';
import { PaymentEvents } from '../src/payments/events';

describe('PaymentEvents', () => {
  it('publishes a payment change event to active subscribers', () => {
    const events = new PaymentEvents();
    const received: unknown[] = [];
    const subscription = events.stream().subscribe(event => received.push(event));
    const payment: PaymentSummary = {
      id: 'payment-1', status: 'succeeded', method: 'card', amountMinor: 12345,
      currency: 'KES', payerLabel: null, isSimulated: true, createdAt: new Date().toISOString(),
    };

    events.publish(payment);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], { type: 'payment', data: payment });
    subscription.unsubscribe();
  });
});
