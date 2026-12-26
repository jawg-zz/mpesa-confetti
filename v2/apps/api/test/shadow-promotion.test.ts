import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { MemoryShadowPaymentRepository } from '../src/payments/shadow.memory.repository';
import {
  ShadowPromotionService,
  ShadowPromotionConflictError,
  ShadowPromotionNotFoundError,
} from '../src/payments/shadow-promotion.service';

async function insertShadow(
  shadows: MemoryShadowPaymentRepository,
  overrides: Record<string, unknown> = {},
) {
  const result = await shadows.insert({
    provider: 'lago',
    providerReference: 'inv-1',
    status: 'succeeded',
    method: 'mpesa',
    amountMinor: 3000,
    currency: 'KES',
    payerLabel: 'Alice Payer',
    organizationId: 'org-1',
    eventType: 'invoice.payment_succeeded',
    sourceWebhookId: 1,
    ...overrides,
  } as never);
  const id = result.id;
  assert.ok(id);
  return id;
}

function categoryOf(report: Awaited<ReturnType<ShadowPromotionService['reconcile']>>, providerReference: string) {
  return report.rows.find((row) => row.providerReference === providerReference)?.category;
}

describe('shadow promotion reconciliation', () => {
  it('classifies blocked, promotable and invalid-field rows with counts and safe rows', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    await insertShadow(shadows, { providerReference: 'inv-blocked', method: null });
    await insertShadow(shadows, { providerReference: 'inv-promotable', method: 'mpesa' });
    await insertShadow(shadows, { providerReference: 'inv-bad-method', method: 'cash' });
    await insertShadow(shadows, { providerReference: 'inv-bad-amount', method: 'card', amountMinor: 10 });
    await insertShadow(shadows, { providerReference: 'inv-bad-currency', method: 'card', currency: 'USD' });

    const report = await service.reconcile();
    assert.equal(report.total, 5);
    assert.equal(report.blocked, 4);
    assert.equal(report.promotable, 1);
    assert.equal(report.promoted, 0);
    assert.equal(report.matched, 0);
    assert.equal(report.conflict, 0);
    assert.equal(report.rows.length, 5);
    assert.equal(categoryOf(report, 'inv-blocked'), 'blocked');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-blocked')?.reason, 'missing-method');
    assert.equal(categoryOf(report, 'inv-promotable'), 'promotable');
    assert.equal(categoryOf(report, 'inv-bad-method'), 'blocked');
    assert.equal(categoryOf(report, 'inv-bad-amount'), 'blocked');
    assert.equal(categoryOf(report, 'inv-bad-currency'), 'blocked');
    assert.ok(report.rows.every((row) => !('payload' in row)), 'reconciliation rows expose no raw payload');
    assert.ok(!JSON.stringify(report).includes('payload'), 'reconciliation report contains no raw payload');
  });

  it('normalizes method case and whitespace before classifying', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    await insertShadow(shadows, { providerReference: 'inv-spaced-method', method: '  MPESA ' });
    const report = await service.reconcile();
    assert.equal(categoryOf(report, 'inv-spaced-method'), 'promotable');
  });

  it('classifies an exact live match as matched and a differing live payment as conflict', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    await insertShadow(shadows, { providerReference: 'inv-matched', method: 'mpesa', amountMinor: 3000 });
    await insertShadow(shadows, { providerReference: 'inv-conflict', method: 'mpesa', amountMinor: 3000 });
    await payments.insertPromoted({ id: '77777777-7777-4777-8777-777777777777', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-matched' });
    await payments.insertPromoted({ id: '88888888-8888-4888-8888-888888888888', method: 'card', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-conflict' });

    const report = await service.reconcile();
    assert.equal(report.matched, 1);
    assert.equal(report.conflict, 1);
    assert.equal(categoryOf(report, 'inv-matched'), 'matched');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-matched')?.paymentId, '77777777-7777-4777-8777-777777777777');
    assert.equal(categoryOf(report, 'inv-conflict'), 'conflict');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-conflict')?.paymentId, '88888888-8888-4888-8888-888888888888');
  });
});

describe('shadow promotion promote()', () => {
  it('promotes a promotable shadow into a succeeded non-simulated live payment and marks it promoted', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-promote', method: 'mpesa', amountMinor: 3000 });

    const result = await service.promote(shadowId);
    assert.equal(result.shadowId, shadowId);
    assert.equal(result.providerReference, 'inv-promote');
    assert.ok(result.paymentId);

    const live = await payments.findByProviderReference('inv-promote');
    assert.equal(live?.id, result.paymentId);
    assert.equal(live?.status, 'succeeded');
    assert.equal(live?.isSimulated, false);
    assert.equal(live?.method, 'mpesa');
    assert.equal(live?.amountMinor, 3000);
    assert.equal(live?.currency, 'KES');
    assert.equal(live?.payerLabel, 'Alice Payer');
    assert.equal((await payments.list()).length, 1);

    const shadow = await shadows.get(shadowId);
    assert.equal(shadow?.promotedPaymentId, result.paymentId);
    assert.ok(shadow?.promotedAt && !Number.isNaN(Date.parse(shadow.promotedAt)));

    const report = await service.reconcile();
    assert.equal(report.promoted, 1);
    assert.equal(categoryOf(report, 'inv-promote'), 'promoted');
  });

  it('is idempotent: a second promote returns the same payment and creates no second live row', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-idempotent', method: 'card', amountMinor: 4200 });

    const first = await service.promote(shadowId);
    const second = await service.promote(shadowId);
    assert.equal(second.paymentId, first.paymentId);
    assert.deepEqual(second, first);
    assert.equal((await payments.list()).length, 1);
    assert.equal((await payments.list()).filter((payment) => !payment.isSimulated).length, 1);
  });

  it('concurrent promotes of the same shadow race to a single live payment', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-race-promote', method: 'mpesa', amountMinor: 3000 });

    const [first, second] = await Promise.all([service.promote(shadowId), service.promote(shadowId)]);
    assert.equal(second.paymentId, first.paymentId);
    assert.equal((await payments.list()).length, 1);
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, first.paymentId);
  });

  it('marks an exactly matched shadow promoted against the existing live payment without duplicating it', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-existing', method: 'mpesa', amountMinor: 3000 });
    const existing = await payments.insertPromoted({ id: '99999999-9999-4999-8999-999999999999', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-existing' });

    const result = await service.promote(shadowId);
    assert.equal(result.paymentId, existing.id);
    assert.equal((await payments.list()).length, 1);
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, existing.id);

    const again = await service.promote(shadowId);
    assert.equal(again.paymentId, existing.id);
    assert.equal((await payments.list()).length, 1);
  });

  it('rejects a missing shadow payment with a 404 error', async () => {
    const service = new ShadowPromotionService(new MemoryShadowPaymentRepository(), new MemoryPaymentRepository());
    await assert.rejects(service.promote('missing-shadow-id'), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionNotFoundError);
      assert.equal((error as { statusCode?: unknown }).statusCode, 404);
      assert.match(String((error as Error).message), /not found/i);
      return true;
    });
  });

  it('rejects blocked shadows with a 409 and creates no live payment', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const noMethodId = await insertShadow(shadows, { providerReference: 'inv-no-method', method: null });
    const badMethodId = await insertShadow(shadows, { providerReference: 'inv-cash', method: 'cash' });
    const badAmountId = await insertShadow(shadows, { providerReference: 'inv-tiny', method: 'mpesa', amountMinor: 10 });

    for (const [shadowId, reason] of [[noMethodId, 'missing-method'], [badMethodId, 'invalid-method'], [badAmountId, 'invalid-amount']] as const) {
      await assert.rejects(service.promote(shadowId), (error: unknown) => {
        assert.ok(error instanceof ShadowPromotionConflictError);
        assert.equal((error as { statusCode?: unknown }).statusCode, 409);
        assert.equal((error as { category?: unknown }).category, 'blocked');
        assert.equal((error as { reason?: unknown }).reason, reason);
        return true;
      });
    }
    assert.equal((await payments.list()).length, 0);
    assert.equal((await shadows.get(noMethodId))?.promotedPaymentId, null);
  });

  it('rejects a conflicting live payment with a 409 and does not mark the shadow promoted', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-clash', method: 'mpesa', amountMinor: 3000 });
    await payments.insertPromoted({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', method: 'card', amountMinor: 1000, currency: 'KES', payerLabel: 'Someone Else', providerReference: 'inv-clash' });

    await assert.rejects(service.promote(shadowId), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionConflictError);
      assert.equal((error as { statusCode?: unknown }).statusCode, 409);
      assert.equal((error as { category?: unknown }).category, 'conflict');
      return true;
    });
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, null);
    assert.equal((await payments.list()).length, 1, 'only the pre-existing conflicting payment remains');
  });

  it('handles a race where insertPromoted returns a differing existing payment as a 409 conflict', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-race', method: 'mpesa', amountMinor: 3000 });
    const originalInsert = payments.insertPromoted.bind(payments);
    payments.insertPromoted = async () => originalInsert({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', method: 'card', amountMinor: 1000, currency: 'KES', payerLabel: 'Racer', providerReference: 'inv-race',
    });
    // Simulate the race: findByProviderReference sees nothing on the
    // first check, so the service reaches insertPromoted, which
    // returns the differing row another actor inserted.
    const originalFind = payments.findByProviderReference.bind(payments);
    let findCalls = 0;
    payments.findByProviderReference = async (reference: string) => {
      findCalls += 1;
      return findCalls === 1 ? null : originalFind(reference);
    };

    await assert.rejects(service.promote(shadowId), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionConflictError);
      assert.equal((error as { category?: unknown }).category, 'conflict');
      return true;
    });
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, null);
  });
});
