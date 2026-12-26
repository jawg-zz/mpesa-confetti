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

  it('completes an active stream when onModuleDestroy is called', () => {
    const events = new PaymentEvents();
    let completed = false;
    const subscription = events.stream().subscribe({
      complete: () => { completed = true; },
    });

    events.onModuleDestroy();

    assert.equal(completed, true);
    subscription.unsubscribe();
  });

  it('caps SSE clients, releases a slot on unsubscribe, and releases on shutdown', () => {
    const original = process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
    process.env.CONFETTI_V2_SSE_MAX_CLIENTS = '2';
    const events = new PaymentEvents();
    try {
      const first = events.stream().subscribe();
      const second = events.stream().subscribe();
      assert.throws(() => events.stream(), (error: unknown) => {
        const failure = error as { getStatus?: () => number; getResponse?: () => unknown };
        assert.equal(failure.getStatus?.(), 503);
        assert.equal((failure.getResponse?.() as { error?: unknown } | undefined)?.error, 'sse-capacity');
        return true;
      });

      // Releasing one subscription frees capacity for a new client.
      first.unsubscribe();
      const replacement = events.stream().subscribe();
      assert.throws(() => events.stream());

      // Shutdown completes remaining streams and frees their slots: with a
      // cap of 2, a post-shutdown stream no longer hits the cap (it completes
      // immediately via the destroyed replay, rather than throwing).
      let completed = 0;
      replacement.unsubscribe();
      const third = events.stream().subscribe({ complete: () => { completed += 1; } });
      events.onModuleDestroy();
      assert.equal(completed, 1);
      third.unsubscribe();
      assert.doesNotThrow(() => events.stream().subscribe().unsubscribe());
      second.unsubscribe();
    } finally {
      events.onModuleDestroy();
      if (original === undefined) delete process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
      else process.env.CONFETTI_V2_SSE_MAX_CLIENTS = original;
    }
  });

  it('clamps the SSE client cap to at least 1', () => {
    const original = process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
    process.env.CONFETTI_V2_SSE_MAX_CLIENTS = '0';
    const events = new PaymentEvents();
    try {
      const only = events.stream().subscribe();
      assert.throws(() => events.stream());
      only.unsubscribe();
      assert.doesNotThrow(() => events.stream().subscribe().unsubscribe());
    } finally {
      events.onModuleDestroy();
      if (original === undefined) delete process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
      else process.env.CONFETTI_V2_SSE_MAX_CLIENTS = original;
    }
  });
});
