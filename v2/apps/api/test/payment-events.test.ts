import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { MessageEvent } from '@nestjs/common';
import type { PaymentSummary } from '@confetti/contracts';
import type { Observable } from 'rxjs';
import { PaymentEvents } from '../src/payments/events';

function assertSseCapacityError(error: unknown) {
  const failure = error as { getStatus?: () => number; getResponse?: () => unknown };
  assert.equal(failure.getStatus?.(), 503);
  assert.equal((failure.getResponse?.() as { error?: unknown } | undefined)?.error, 'sse-capacity');
}

function subscribeExpectingCapacityError(source: Observable<MessageEvent>) {
  let error: unknown;
  source.subscribe({ error: (caught: unknown) => { error = caught; } });
  assertSseCapacityError(error);
}

function withSseMaxClients(value: string, run: (events: PaymentEvents) => void) {
  const original = process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
  process.env.CONFETTI_V2_SSE_MAX_CLIENTS = value;
  const events = new PaymentEvents();
  try {
    run(events);
  } finally {
    events.onModuleDestroy();
    if (original === undefined) delete process.env.CONFETTI_V2_SSE_MAX_CLIENTS;
    else process.env.CONFETTI_V2_SSE_MAX_CLIENTS = original;
  }
}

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

  it('reserves nothing for an unsubscribed observable', () => {
    withSseMaxClients('1', (events) => {
      const pending = events.stream();
      assert.equal(events.hasCapacity(), true);
      assert.equal(events.canAccept(), true);

      const first = pending.subscribe();
      assert.equal(events.hasCapacity(), false);

      // Creating another observable while full neither throws nor reserves;
      // only subscribing it is rejected, and it can subscribe once a slot frees.
      const second = events.stream();
      subscribeExpectingCapacityError(second);

      first.unsubscribe();
      assert.equal(events.hasCapacity(), true);
      const secondSubscription = second.subscribe();
      assert.equal(events.hasCapacity(), false);
      secondSubscription.unsubscribe();

      // Any number of unsubscribed observables still hold no slot.
      events.stream();
      events.stream();
      assert.equal(events.hasCapacity(), true);
    });
  });

  it('counts each subscription when one observable is subscribed twice', () => {
    withSseMaxClients('2', (events) => {
      const shared = events.stream();
      const first = shared.subscribe();
      const second = shared.subscribe();
      assert.equal(events.hasCapacity(), false);
      assert.equal(events.canAccept(), false);

      subscribeExpectingCapacityError(shared);

      first.unsubscribe();
      assert.equal(events.hasCapacity(), true);
      const third = shared.subscribe();
      assert.equal(events.hasCapacity(), false);

      second.unsubscribe();
      third.unsubscribe();
      assert.equal(events.hasCapacity(), true);
    });
  });

  it('releases exactly once on unsubscribe and on shutdown completion', () => {
    withSseMaxClients('2', (events) => {
      const first = events.stream().subscribe();
      const second = events.stream().subscribe();

      first.unsubscribe();
      first.unsubscribe();
      // Only first's slot was freed: exactly one replacement fits alongside second.
      const replacement = events.stream().subscribe();
      assert.equal(events.hasCapacity(), false);
      subscribeExpectingCapacityError(events.stream());

      // Shutdown completes the remaining streams, releasing each exactly once.
      replacement.unsubscribe();
      let completed = 0;
      const watched = events.stream().subscribe({ complete: () => { completed += 1; } });
      events.onModuleDestroy();
      assert.equal(completed, 1);
      second.unsubscribe();
      watched.unsubscribe();
      replacement.unsubscribe();
      assert.equal(events.hasCapacity(), true);

      // A post-shutdown subscription completes immediately and releases its slot.
      let lateCompleted = 0;
      const late = events.stream().subscribe({ complete: () => { lateCompleted += 1; } });
      late.unsubscribe();
      assert.equal(lateCompleted, 1);
      assert.equal(events.hasCapacity(), true);
    });
  });

  it('caps SSE clients, releases a slot on unsubscribe, and releases on shutdown', () => {
    withSseMaxClients('2', (events) => {
      const first = events.stream().subscribe();
      const second = events.stream().subscribe();
      assert.equal(events.hasCapacity(), false);
      // Creation does not throw; the cap is enforced per subscription.
      const overflow = events.stream();
      subscribeExpectingCapacityError(overflow);

      // Releasing one subscription frees capacity for a new client.
      first.unsubscribe();
      const replacement = events.stream().subscribe();
      assert.equal(events.hasCapacity(), false);
      subscribeExpectingCapacityError(events.stream());

      // Shutdown completes remaining streams and frees their slots: with a
      // cap of 2, a post-shutdown stream no longer hits the cap (it completes
      // immediately via the destroyed replay, rather than erroring).
      let completed = 0;
      replacement.unsubscribe();
      const third = events.stream().subscribe({ complete: () => { completed += 1; } });
      events.onModuleDestroy();
      assert.equal(completed, 1);
      third.unsubscribe();
      assert.doesNotThrow(() => events.stream().subscribe().unsubscribe());
      assert.equal(events.hasCapacity(), true);
      second.unsubscribe();
    });
  });

  it('clamps the SSE client cap to at least 1', () => {
    withSseMaxClients('0', (events) => {
      const only = events.stream().subscribe();
      assert.equal(events.hasCapacity(), false);
      // Unsubscribed creation reserves nothing and does not throw.
      const overflow = events.stream();
      subscribeExpectingCapacityError(overflow);
      only.unsubscribe();
      assert.equal(events.hasCapacity(), true);
      const replacement = events.stream().subscribe();
      assert.equal(events.hasCapacity(), false);
      replacement.unsubscribe();
      assert.equal(events.hasCapacity(), true);
    });
  });
});
