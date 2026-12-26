import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { MemoryShadowPaymentRepository } from '../src/payments/shadow.memory.repository';
import { PostgresShadowPaymentRepository } from '../src/payments/shadow.postgres.repository';
import {
  ShadowPromotionService,
  ShadowMethodCorrectionBadRequestError,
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

function shadowRowFor(shadows: MemoryShadowPaymentRepository, shadowId: string) {
  const rows = (shadows as unknown as { rows: Array<{ id: string; promotedAt: string | null; promotedPaymentId: string | null }> }).rows;
  const row = rows.find((candidate) => candidate.id === shadowId);
  assert.ok(row);
  return row;
}

function paymentStoreFor(payments: MemoryPaymentRepository) {
  return payments as unknown as { rows: Map<string, unknown>; byProviderReference: Map<string, string> };
}

function assertConflict(error: unknown, reason?: string) {
  assert.ok(error instanceof ShadowPromotionConflictError);
  assert.equal((error as { statusCode?: unknown }).statusCode, 409);
  assert.equal((error as { category?: unknown }).category, 'conflict');
  if (reason) assert.equal((error as { reason?: unknown }).reason, reason);
  return true;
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

  it('does not classify stale or orphaned promoted markers as promoted', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const deletedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const orphanId = await insertShadow(shadows, { providerReference: 'inv-orphan-promotable' });
    await shadows.markPromoted(orphanId, deletedId, 'mpesa');
    const orphanMatchedId = await insertShadow(shadows, { providerReference: 'inv-orphan-matched' });
    await payments.insertPromoted({ id: '11111111-1111-4111-8111-111111111111', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-orphan-matched' });
    await shadows.markPromoted(orphanMatchedId, deletedId, 'mpesa');
    const orphanConflictId = await insertShadow(shadows, { providerReference: 'inv-orphan-conflict' });
    await payments.insertPromoted({ id: '22222222-2222-4222-8222-222222222222', method: 'card', amountMinor: 1000, currency: 'KES', payerLabel: 'Bob Payer', providerReference: 'inv-orphan-conflict' });
    await shadows.markPromoted(orphanConflictId, deletedId, 'mpesa');
    const promotedAtOnlyId = await insertShadow(shadows, { providerReference: 'inv-promoted-at-only' });
    shadowRowFor(shadows, promotedAtOnlyId).promotedAt = new Date().toISOString();

    const report = await service.reconcile();
    assert.equal(report.promoted, 0, 'no stale marker is trusted as promoted');
    assert.equal(report.promotable, 2, 'orphaned markers with no live payment are promotable again');
    assert.equal(report.matched, 1, 'an orphaned marker with a matching live payment is matched');
    assert.equal(report.conflict, 1, 'an orphaned marker with a differing live payment is a conflict');
    assert.equal(categoryOf(report, 'inv-orphan-promotable'), 'promotable');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-orphan-promotable')?.paymentId, null);
    assert.equal(categoryOf(report, 'inv-orphan-matched'), 'matched');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-orphan-matched')?.paymentId, '11111111-1111-4111-8111-111111111111');
    assert.equal(categoryOf(report, 'inv-orphan-conflict'), 'conflict');
    assert.equal(categoryOf(report, 'inv-promoted-at-only'), 'promotable', 'a promotedAt-only marker with no live payment is promotable, not promoted');
    assert.equal(report.rows.find((row) => row.providerReference === 'inv-promoted-at-only')?.promotedPaymentId, null);
    assert.ok(report.rows.find((row) => row.providerReference === 'inv-promoted-at-only')?.promotedAt);
  });

  it('validates a shadow before trusting its promoted marker in reconciliation', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-blocked-marker', method: null });
    const live = await payments.insertPromoted({ id: '33333333-3333-4333-8333-333333333333', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-blocked-marker' });
    const blockedRow = shadowRowFor(shadows, shadowId);
    blockedRow.promotedAt = new Date().toISOString();
    blockedRow.promotedPaymentId = live.id;

    const report = await service.reconcile();
    assert.equal(report.promoted, 0);
    assert.equal(report.blocked, 1);
    assert.equal(categoryOf(report, 'inv-blocked-marker'), 'blocked');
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

  it('recreates the live payment when the marked live payment was deleted (orphan marker) and repairs the marker', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-orphan-recreate', method: 'mpesa', amountMinor: 3000 });
    const deletedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await shadows.markPromoted(shadowId, deletedId, 'mpesa');
    assert.equal(await payments.get(deletedId), null, 'the marked live payment no longer exists');
    const before = await service.reconcile();
    assert.equal(categoryOf(before, 'inv-orphan-recreate'), 'promotable');
    assert.equal(before.rows.find((row) => row.providerReference === 'inv-orphan-recreate')?.paymentId, null);

    const result = await service.promote(shadowId);
    assert.ok(result.paymentId, 'promotion never reports success with a null paymentId');
    assert.notEqual(result.paymentId, deletedId);
    const live = await payments.findByProviderReference('inv-orphan-recreate');
    assert.equal(live?.id, result.paymentId);
    assert.equal(live?.status, 'succeeded');
    assert.equal(live?.isSimulated, false);
    assert.equal(live?.payerLabel, 'Alice Payer');
    assert.equal((await payments.list()).length, 1);
    const shadow = await shadows.get(shadowId);
    assert.equal(shadow?.promotedPaymentId, result.paymentId, 'the stale marker is repaired to the recreated payment');
    assert.ok(shadow?.promotedAt);

    const again = await service.promote(shadowId);
    assert.equal(again.paymentId, result.paymentId, 're-promoting after repair is idempotent');
    assert.equal((await payments.list()).length, 1);
    assert.equal(categoryOf(await service.reconcile(), 'inv-orphan-recreate'), 'promoted');
  });

  it('recreates and repairs a promotedAt-only marker left after the live payment is deleted (ON DELETE SET NULL)', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-set-null-recreate', method: 'mpesa', amountMinor: 3000 });
    const first = await service.promote(shadowId);
    assert.ok(first.paymentId);
    // Simulate deleting the live payment: the FK sets
    // promoted_payment_id to null but promoted_at remains.
    const store = paymentStoreFor(payments);
    store.rows.delete(first.paymentId as string);
    store.byProviderReference.delete('inv-set-null-recreate');
    shadowRowFor(shadows, shadowId).promotedPaymentId = null;
    const stale = await shadows.get(shadowId);
    assert.ok(stale?.promotedAt, 'promotedAt survives the deletion');
    assert.equal(stale?.promotedPaymentId, null);
    assert.equal(await payments.get(first.paymentId as string), null);
    assert.equal(categoryOf(await service.reconcile(), 'inv-set-null-recreate'), 'promotable');

    const result = await service.promote(shadowId);
    assert.ok(result.paymentId, 'promotion never reports success with a null paymentId');
    assert.notEqual(result.paymentId, first.paymentId, 'a new live payment is created');
    assert.equal((await payments.list()).length, 1, 'only the recreated live payment remains');
    assert.equal((await payments.findByProviderReference('inv-set-null-recreate'))?.id, result.paymentId);
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, result.paymentId, 'the promotedAt-only marker is repaired');
  });

  it('adopts an existing matching live payment for a promotedAt-only marker and repairs the marker', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-promoted-at-only-adopt', method: 'mpesa', amountMinor: 3000 });
    const existing = await payments.insertPromoted({ id: '22222222-2222-4222-8222-222222222222', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-promoted-at-only-adopt' });
    shadowRowFor(shadows, shadowId).promotedAt = new Date().toISOString();

    const result = await service.promote(shadowId);
    assert.equal(result.paymentId, existing.id);
    assert.equal((await payments.list()).length, 1, 'no duplicate live payment is created');
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, existing.id, 'the promotedAt-only marker is repaired with the adopted payment id');
  });

  it('rejects a marker pointing to a different live payment with a 409 and leaves it unchanged', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-wrong-marker', method: 'mpesa', amountMinor: 3000 });
    const wrong = await payments.insertPromoted({ id: '33333333-3333-4333-8333-333333333333', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-someone-else' });
    await shadows.markPromoted(shadowId, wrong.id, 'mpesa');

    await assert.rejects(service.promote(shadowId), (error: unknown) => assertConflict(error, 'live-payment-differs'));
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, wrong.id, 'the wrong marker is not overwritten');
    assert.equal(await payments.findByProviderReference('inv-wrong-marker'), null, 'no live payment is created for the shadow reference');
    assert.equal((await payments.list()).length, 1);
    assert.equal(categoryOf(await service.reconcile(), 'inv-wrong-marker'), 'conflict');
  });

  it('rejects a marker pointing to a differing live payment with a 409 and leaves it unchanged', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-differing-marker', method: 'mpesa', amountMinor: 3000 });
    const differing = await payments.insertPromoted({ id: '44444444-4444-4444-8444-444444444444', method: 'card', amountMinor: 1000, currency: 'KES', payerLabel: 'Bob Payer', providerReference: 'inv-differing-marker' });
    await shadows.markPromoted(shadowId, differing.id, 'mpesa');

    await assert.rejects(service.promote(shadowId), (error: unknown) => assertConflict(error, 'live-payment-differs'));
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, differing.id, 'the differing marker is not overwritten');
    assert.equal((await payments.list()).length, 1);
    assert.equal(categoryOf(await service.reconcile(), 'inv-differing-marker'), 'conflict');
  });

  it('treats a live match with isSimulated=true or a different payerLabel as a conflict, not a match', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const simulatedShadowId = await insertShadow(shadows, { providerReference: 'inv-simulated-live', method: 'mpesa', amountMinor: 3000 });
    const simulatedLive = await payments.insertPromoted({ id: '55555555-5555-4555-8555-555555555555', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-simulated-live' });
    simulatedLive.isSimulated = true;
    assert.equal((await payments.get(simulatedLive.id))?.isSimulated, true, 'setup: the only difference is isSimulated');
    const payerShadowId = await insertShadow(shadows, { providerReference: 'inv-payer-differs', method: 'mpesa', amountMinor: 3000 });
    await payments.insertPromoted({ id: '66666666-6666-4666-8666-666666666666', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Bob Payer', providerReference: 'inv-payer-differs' });
    const nullPayerShadowId = await insertShadow(shadows, { providerReference: 'inv-null-payer', method: 'mpesa', amountMinor: 3000, payerLabel: null });
    const nullPayerLive = await payments.insertPromoted({ id: '77777777-7777-4777-8777-777777777777', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: null, providerReference: 'inv-null-payer' });

    const report = await service.reconcile();
    assert.equal(report.conflict, 2, 'isSimulated=true and differing payerLabel are conflicts');
    assert.equal(report.matched, 1, 'null payerLabel on both sides still matches (null-normalized)');
    assert.equal(categoryOf(report, 'inv-simulated-live'), 'conflict');
    assert.equal(categoryOf(report, 'inv-payer-differs'), 'conflict');
    assert.equal(categoryOf(report, 'inv-null-payer'), 'matched');

    await assert.rejects(service.promote(simulatedShadowId), (error: unknown) => assertConflict(error, 'live-payment-differs'));
    await assert.rejects(service.promote(payerShadowId), (error: unknown) => assertConflict(error, 'live-payment-differs'));
    assert.equal((await shadows.get(simulatedShadowId))?.promotedPaymentId, null, 'a simulated live payment is never adopted');
    assert.equal((await shadows.get(payerShadowId))?.promotedPaymentId, null);
    const adopted = await service.promote(nullPayerShadowId);
    assert.equal(adopted.paymentId, nullPayerLive.id);
    assert.equal((await payments.list()).length, 3, 'conflicts create no live payment and the match adopts without duplicating');
  });

  it('fails with a conflict when markPromoted returns null instead of reporting success', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-mark-null', method: 'mpesa', amountMinor: 3000 });
    let seenExpectedMethod: string | null = null;
    shadows.markPromoted = async (_id, _paymentId, expectedMethod) => {
      seenExpectedMethod = expectedMethod;
      return null;
    };

    await assert.rejects(service.promote(shadowId), (error: unknown) => assertConflict(error, 'mark-promoted-failed'));
    assert.equal(seenExpectedMethod, 'mpesa', 'promote passes the validated method as the expected method');
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, null, 'no success is reported when the marker was not written');
  });

  it('returns 409 and does not report success when the method is corrected concurrently before markPromoted (insert path)', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-method-changed-during-promote', method: 'mpesa', amountMinor: 3000 });
    const originalInsert = payments.insertPromoted.bind(payments);
    payments.insertPromoted = async (input) => {
      // Correction lands after promotion validated 'mpesa' but
      // before markPromoted: the repository guard must reject the
      // stale snapshot instead of marking the corrected row.
      const corrected = await shadows.correctMethod(shadowId, 'card', 'concurrent correction');
      assert.ok(corrected, 'setup: the concurrent correction lands');
      return originalInsert(input);
    };

    await assert.rejects(service.promote(shadowId), (error: unknown) => assertConflict(error, 'mark-promoted-failed'));
    const shadow = await shadows.get(shadowId);
    assert.equal(shadow?.method, 'card', 'the concurrent correction stands');
    assert.equal(shadow?.promotedPaymentId, null, 'no false success: the shadow is not marked promoted');
    assert.equal(shadow?.promotedAt, null, 'no false success: promotedAt is not stamped');
    assert.equal((await payments.list()).length, 1, 'the live payment was already inserted before the 409 (acceptable, but not a 200)');
  });

  it('fails with a conflict when markPromoted returns a row linking a different payment', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-mark-wrong-link', method: 'mpesa', amountMinor: 3000 });
    shadows.markPromoted = async (id) => {
      const row = await shadows.get(id);
      return row ? { ...row, promotedAt: new Date().toISOString(), promotedPaymentId: '99999999-9999-4999-8999-999999999999' } : null;
    };

    await assert.rejects(service.promote(shadowId), (error: unknown) => assertConflict(error, 'mark-promoted-failed'));
  });

  it('validates before trusting a promoted marker: a blocked shadow with a marker is rejected, not idempotent success', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-blocked-with-marker', method: null });
    const live = await payments.insertPromoted({ id: '88888888-8888-4888-8888-888888888888', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-blocked-with-marker' });
    const blockedRow = shadowRowFor(shadows, shadowId);
    blockedRow.promotedAt = new Date().toISOString();
    blockedRow.promotedPaymentId = live.id;

    await assert.rejects(service.promote(shadowId), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionConflictError);
      assert.equal((error as { statusCode?: unknown }).statusCode, 409);
      assert.equal((error as { category?: unknown }).category, 'blocked');
      assert.equal((error as { reason?: unknown }).reason, 'missing-method');
      return true;
    });
    assert.equal((await shadows.get(shadowId))?.promotedPaymentId, live.id, 'the marker is left unchanged');
    assert.equal((await payments.list()).length, 1);
  });
});

describe('shadow method correction', () => {
  it('corrects a blocked unpromoted row so reconciliation classifies it as promotable, without promoting', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-correct-blocked', method: null });

    const before = await service.reconcile();
    assert.equal(categoryOf(before, 'inv-correct-blocked'), 'blocked');
    assert.equal(before.rows.find((row) => row.providerReference === 'inv-correct-blocked')?.reason, 'missing-method');

    const corrected = await service.correctMethod(shadowId, ' CARD ', '  operator verified card  ');
    assert.equal(corrected.id, shadowId);
    assert.equal(corrected.method, 'card');
    assert.equal(corrected.methodCorrectedFrom, null, 'previous method was null');
    assert.equal(corrected.methodCorrectionNote, 'operator verified card', 'note is trimmed');
    assert.ok(corrected.methodCorrectedAt && !Number.isNaN(Date.parse(corrected.methodCorrectedAt)), 'methodCorrectedAt is stamped');
    assert.equal(corrected.amountMinor, 3000, 'correction never changes the amount');
    assert.equal(corrected.status, 'succeeded', 'correction never changes the status');
    assert.equal(corrected.providerReference, 'inv-correct-blocked', 'correction never changes the provider reference');
    assert.equal(corrected.promotedAt, null, 'correction never promotes');
    assert.equal(corrected.promotedPaymentId, null, 'correction never promotes');
    assert.equal((await payments.list()).length, 0, 'correction creates no live payment');

    const stored = await shadows.get(shadowId);
    assert.equal(stored?.method, 'card');
    assert.equal(stored?.methodCorrectedAt, corrected.methodCorrectedAt);
    assert.equal((await shadows.list(20))[0].methodCorrectionNote, 'operator verified card');

    const after = await service.reconcile();
    assert.equal(categoryOf(after, 'inv-correct-blocked'), 'promotable');
    assert.equal(after.promotable, 1);
    assert.equal(after.blocked, 0);
  });

  it('records the previous method as methodCorrectedFrom on a later correction', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-correct-from-mpesa', method: 'mpesa' });

    const corrected = await service.correctMethod(shadowId, 'card');
    assert.equal(corrected.method, 'card');
    assert.equal(corrected.methodCorrectedFrom, 'mpesa');
    assert.equal(corrected.methodCorrectionNote, null, 'an omitted note is stored as null');
    assert.ok(corrected.methodCorrectedAt && !Number.isNaN(Date.parse(corrected.methodCorrectedAt)));
    assert.equal(corrected.promotedAt, null);
    assert.equal((await payments.list()).length, 0, 'correction alone never promotes');
  });

  it('rejects invalid method/note with 400, missing rows with 404, and promoted rows with 409', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    const shadowId = await insertShadow(shadows, { providerReference: 'inv-correct-rejects', method: 'mpesa' });

    for (const invalid of ['cash', '', '   ', 42, null, undefined]) {
      await assert.rejects(service.correctMethod(shadowId, invalid as never), (error: unknown) => {
        assert.ok(error instanceof ShadowMethodCorrectionBadRequestError);
        assert.equal((error as { statusCode?: unknown }).statusCode, 400);
        assert.equal((error as { code?: unknown }).code, 'invalid-method');
        return true;
      });
    }
    await assert.rejects(service.correctMethod(shadowId, 'card', 'x'.repeat(501)), (error: unknown) => {
      assert.equal((error as { statusCode?: unknown }).statusCode, 400);
      assert.equal((error as { code?: unknown }).code, 'invalid-method-correction-note');
      return true;
    });
    await assert.rejects(service.correctMethod(shadowId, 'card', 42 as never), (error: unknown) => {
      assert.equal((error as { statusCode?: unknown }).statusCode, 400);
      return true;
    });
    const unchanged = await shadows.get(shadowId);
    assert.equal(unchanged?.method, 'mpesa', 'rejected corrections leave the method unchanged');
    assert.equal(unchanged?.methodCorrectedAt, null);
    assert.equal(unchanged?.methodCorrectionNote, null);

    await assert.rejects(service.correctMethod('missing-shadow-id', 'card'), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionNotFoundError);
      assert.equal((error as { statusCode?: unknown }).statusCode, 404);
      return true;
    });

    const promotedId = await insertShadow(shadows, { providerReference: 'inv-correct-promoted', method: 'mpesa' });
    await service.promote(promotedId);
    await assert.rejects(service.correctMethod(promotedId, 'card', 'too late'), (error: unknown) => {
      assert.ok(error instanceof ShadowPromotionConflictError);
      assert.equal((error as { statusCode?: unknown }).statusCode, 409);
      assert.equal((error as { code?: unknown }).code, 'shadow-promotion-conflict');
      return true;
    });
    assert.equal((await shadows.get(promotedId))?.method, 'mpesa', 'a promoted row refuses correction');

    const promotedAtOnlyId = await insertShadow(shadows, { providerReference: 'inv-correct-promoted-at-only', method: 'mpesa' });
    shadowRowFor(shadows, promotedAtOnlyId).promotedAt = new Date().toISOString();
    await assert.rejects(service.correctMethod(promotedAtOnlyId, 'card'), (error: unknown) => {
      assert.equal((error as { statusCode?: unknown }).statusCode, 409);
      assert.equal((error as { code?: unknown }).code, 'shadow-promotion-conflict');
      return true;
    });

    assert.equal(await shadows.correctMethod(promotedId, 'card'), null, 'memory repository refuses promoted rows');
    assert.equal(await shadows.correctMethod(promotedAtOnlyId, 'card'), null, 'memory repository refuses promotedAt-only rows');
    assert.equal(await shadows.correctMethod('missing-shadow-id', 'card'), null, 'memory repository returns null for missing rows');
  });

  it('rejects correction with 409 live-payment-exists when a live payment already exists for the provider reference', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPromotionService(shadows, payments);
    // Matched live payment: correcting mpesa -> card would move this
    // matched (unpromoted) row into conflict.
    const matchedId = await insertShadow(shadows, { providerReference: 'inv-correct-live-matched', method: 'mpesa', amountMinor: 3000 });
    await payments.insertPromoted({ id: '12121212-1212-4121-8121-121212121212', method: 'mpesa', amountMinor: 3000, currency: 'KES', payerLabel: 'Alice Payer', providerReference: 'inv-correct-live-matched' });
    // Differing live payment for the same reference class: also refused.
    const conflictingId = await insertShadow(shadows, { providerReference: 'inv-correct-live-conflicting', method: 'mpesa', amountMinor: 3000 });
    await payments.insertPromoted({ id: '34343434-3434-4343-8343-343434343434', method: 'card', amountMinor: 1000, currency: 'KES', payerLabel: 'Bob Payer', providerReference: 'inv-correct-live-conflicting' });

    for (const shadowId of [matchedId, conflictingId]) {
      await assert.rejects(service.correctMethod(shadowId, 'card', 'operator verified card'), (error: unknown) => {
        assert.ok(error instanceof ShadowPromotionConflictError);
        assert.equal((error as { statusCode?: unknown }).statusCode, 409);
        assert.equal((error as { category?: unknown }).category, 'conflict');
        assert.equal((error as { reason?: unknown }).reason, 'live-payment-exists');
        assert.equal((error as { code?: unknown }).code, 'live-payment-exists');
        return true;
      });
      const unchanged = await shadows.get(shadowId);
      assert.equal(unchanged?.method, 'mpesa', 'a refused correction leaves the method unchanged');
      assert.equal(unchanged?.methodCorrectedAt, null, 'a refused correction writes no audit fields');
      assert.equal(unchanged?.methodCorrectionNote, null);
    }
    assert.equal((await payments.list()).length, 2, 'refused corrections create no live payment');
  });

  it('PostgreSQL correctMethod uses parameterized guarded SQL and maps the audit fields', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const correctedAt = new Date().toISOString();
    const correctedRow = {
      id: '99999999-9999-4999-8999-999999999999', provider: 'lago', provider_reference: 'inv-correct-pg',
      status: 'succeeded', method: 'card', amount_minor: '3000', currency: 'KES',
      payer_label: 'Alice Payer', organization_id: 'org-1', event_type: 'invoice.payment_succeeded',
      source_webhook_id: '7', created_at: new Date().toISOString(), promoted_at: null, promoted_payment_id: null,
      method_corrected_at: correctedAt, method_corrected_from: 'mpesa',
      method_correction_note: 'operator verified card',
    };
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('UPDATE confetti_v2.shadow_payments')) {
          return { rows: [{ ...correctedRow, method: values?.[1], method_correction_note: values?.[2] }], rowCount: 1 };
        }
        if (sql.includes('FROM confetti_v2.shadow_payments')) return { rows: [correctedRow], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);

    const updated = await repository.correctMethod(correctedRow.id, 'card', 'operator verified card');
    assert.equal(updated?.method, 'card');
    assert.equal(updated?.methodCorrectedFrom, 'mpesa');
    assert.equal(updated?.methodCorrectionNote, 'operator verified card');
    assert.equal(updated?.methodCorrectedAt, correctedAt);
    assert.equal(updated?.amountMinor, 3000);
    assert.equal(updated?.providerReference, 'inv-correct-pg');
    assert.equal(updated?.promotedAt, null);
    const updateCall = calls.at(-1);
    assert.match(updateCall?.sql ?? '', /UPDATE confetti_v2\.shadow_payments/);
    assert.match(updateCall?.sql ?? '', /SET method = \$2, method_corrected_at = now\(\), method_corrected_from = method, method_correction_note = \$3, updated_at = now\(\)/);
    assert.match(updateCall?.sql ?? '', /WHERE id = \$1 AND promoted_at IS NULL AND promoted_payment_id IS NULL/);
    assert.match(updateCall?.sql ?? '', /method_corrected_at, method_corrected_from, method_correction_note/, 'RETURNING includes the audit columns');
    assert.deepEqual(updateCall?.values, [correctedRow.id, 'card', 'operator verified card']);
    assert.ok(!(updateCall?.sql ?? '').includes(correctedRow.id), 'id is parameterized, never interpolated');
    assert.ok(!(updateCall?.sql ?? '').includes('operator verified card'), 'note is parameterized, never interpolated');

    const fetched = await repository.get(correctedRow.id);
    assert.equal(fetched?.methodCorrectedFrom, 'mpesa');
    assert.equal(fetched?.methodCorrectionNote, 'operator verified card');
    assert.match(calls.at(-1)?.sql ?? '', /method_corrected_at, method_corrected_from, method_correction_note/, 'get() SELECT includes the audit columns');
    const listed = await repository.list(20);
    assert.equal(listed[0].methodCorrectedAt, correctedAt);
    assert.match(calls.at(-1)?.sql ?? '', /method_corrected_at, method_corrected_from, method_correction_note/, 'list() SELECT includes the audit columns');

    const nullRepository = new PostgresShadowPaymentRepository({
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 0 };
      },
    } as never);
    assert.equal(await nullRepository.correctMethod(correctedRow.id, 'card'), null, 'a guarded update matching no unpromoted row returns null');
    assert.deepEqual(calls.at(-1)?.values, [correctedRow.id, 'card', null], 'an omitted note is passed as a null parameter');
  });
});
