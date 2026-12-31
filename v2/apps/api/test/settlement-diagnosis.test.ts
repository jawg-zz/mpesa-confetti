import { it } from 'node:test';
import assert from 'node:assert/strict';
import { checkSettlement } from '../src/payments/settlement';
import { deliveryExceptions } from '../src/payments/delivery-health';
import { DeliveryStore } from '../src/payments/delivery-store';

const invoice = { lago_id: 'invoice-test', status: 'finalized', payment_status: 'succeeded', currency: 'KES',
  total_amount_cents: 200, total_paid_amount_cents: 200, payment_method: 'card' };

function reason(patch: Record<string, unknown>) {
  const result = checkSettlement({ ...invoice, ...patch }, null, invoice.lago_id, 200);
  assert.ok('reason' in result);
  return result.reason;
}

it('keeps exceptional succeeded invoice totals unconfirmed with precise diagnosis', () => {
  assert.equal(reason({ total_paid_amount_cents: 250 }), 'overpayment');
  assert.equal(reason({ total_paid_amount_cents: 0 }), 'zero-paid');
  assert.equal(reason({ total_paid_amount_cents: 150 }), 'partial-payment');
  assert.equal(reason({ status: 'voided' }), 'voided-success');
  for (const patch of [{ total_paid_amount_cents: 250 }, { total_paid_amount_cents: 0 },
    { total_paid_amount_cents: 150 }, { status: 'voided' }]) {
    const result = checkSettlement({ ...invoice, ...patch }, null, invoice.lago_id, 200);
    assert.ok('reason' in result, 'diagnosed cases must never confirm');
  }
});

it('projects the precise fixed diagnosis in admin exception output', async () => {
  const reasons = ['overpayment', 'zero-paid', 'partial-payment', 'voided-success'];
  for (const reason of reasons) {
    const store = new DeliveryStore({ query: async () => ({ rows: [{ key: '0123456789abcdef', reason, seen: 'now' }] }) } as never);
    assert.equal((await deliveryExceptions(store)).items[0].reason, reason);
  }
});
