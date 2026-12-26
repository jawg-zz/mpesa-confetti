import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MemoryShadowPaymentRepository } from '../src/payments/shadow.memory.repository';
import { PostgresShadowPaymentRepository } from '../src/payments/shadow.postgres.repository';
import { mapLagoEventToShadowPayment } from '../src/payments/shadow-mapper';
import { ShadowPaymentsService } from '../src/payments/shadow-payments.service';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { ShadowPromotionService } from '../src/payments/shadow-promotion.service';
import { MemoryWebhookInboxRepository } from '../src/webhooks/memory.repository';
import { PostgresWebhookInboxRepository } from '../src/webhooks/postgres.repository';

function succeededInvoice(overrides: Record<string, unknown> = {}) {
  return {
    lago_id: 'inv-1',
    payment_status: 'succeeded',
    total_amount_cents: 2500,
    currency: 'KES',
    customer: { name: 'Alice Payer' },
    ...overrides,
  };
}

function succeededEvent(overrides: Record<string, unknown> = {}) {
  return {
    webhook_type: 'invoice.payment_succeeded',
    organization_id: 'org-1',
    invoice: succeededInvoice(),
    ...overrides,
  };
}

describe('Lago shadow mapper', () => {
  it('maps a successful invoice event directly, with method null when not clearly present', () => {
    const result = mapLagoEventToShadowPayment(succeededEvent());
    assert.equal(result.kind, 'mapped');
    assert.equal(result.reason, null);
    assert.deepEqual(result.candidate, {
      provider: 'lago',
      providerReference: 'inv-1',
      status: 'succeeded',
      method: null,
      amountMinor: 2500,
      currency: 'KES',
      payerLabel: 'Alice Payer',
      organizationId: 'org-1',
      eventType: 'invoice.payment_succeeded',
      sourceWebhookId: null,
    });
  });

  it('extracts the invoice from payment.payable and accepts paid case-insensitively', () => {
    const result = mapLagoEventToShadowPayment({
      webhookType: 'payment.succeeded',
      payment: {
        payable: {
          lago_id: 'inv-payable-1',
          payment_status: 'PAID',
          total_amount_cents: 100,
          currency: ' kes ',
          customer: { name: 'Payable Payer' },
        },
      },
    });
    assert.equal(result.kind, 'mapped');
    assert.equal(result.candidate?.providerReference, 'inv-payable-1');
    assert.equal(result.candidate?.amountMinor, 100);
    assert.equal(result.candidate?.currency, 'KES', 'explicit kes currency maps to KES case-insensitively after trimming');
    assert.equal(result.candidate?.payerLabel, 'Payable Payer');
    assert.equal(result.candidate?.eventType, 'payment.succeeded');
    assert.equal(result.candidate?.organizationId, null);
  });

  it('uses invoice.id when lago_id is absent and falls back to event customer name', () => {
    const result = mapLagoEventToShadowPayment({
      organization_id: 123,
      customer: { name: 'Event Customer' },
      invoice: { id: 'inv-fallback-id', payment_status: 'Succeeded', total_amount_cents: 100000000, currency: 'KES' },
    });
    assert.equal(result.kind, 'mapped');
    assert.equal(result.candidate?.providerReference, 'inv-fallback-id');
    assert.equal(result.candidate?.amountMinor, 100000000);
    assert.equal(result.candidate?.payerLabel, 'Event Customer');
    assert.equal(result.candidate?.organizationId, null, 'non-string organization_id maps to null');
  });

  it('keeps a clear string payment method and otherwise leaves method null', () => {
    const withMethod = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: 'mpesa' }) }));
    assert.equal(withMethod.candidate?.method, 'mpesa');
    const numericMethod = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: 42 }) }));
    assert.equal(numericMethod.candidate?.method, null, 'a non-string method is never guessed');
    const emptyPayer = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ customer: { name: '  ' } }) }));
    assert.equal(emptyPayer.candidate?.payerLabel, null, 'a blank payer name maps to null');
  });

  it('ignores pending and failed payment statuses', () => {
    for (const status of ['pending', 'failed']) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_status: status }) }));
      assert.equal(result.kind, 'ignored', `${status} must be ignored`);
      assert.equal(result.candidate, null);
      assert.match(result.reason ?? '', /payment-not-succeeded/);
    }
    const missingStatus = mapLagoEventToShadowPayment({ invoice: succeededInvoice({ payment_status: undefined }) });
    assert.equal(missingStatus.kind, 'ignored');
    assert.match(missingStatus.reason ?? '', /payment-not-succeeded/);
  });

  it('ignores missing or non-object invoices and non-object events', () => {
    assert.equal(mapLagoEventToShadowPayment({ webhook_type: 'x' }).reason, 'missing-invoice');
    assert.equal(mapLagoEventToShadowPayment({ invoice: 'nope' }).reason, 'missing-invoice');
    assert.equal(mapLagoEventToShadowPayment(null).kind, 'ignored');
    assert.equal(mapLagoEventToShadowPayment('nope').kind, 'ignored');
    assert.equal(mapLagoEventToShadowPayment([1, 2]).kind, 'ignored');
  });

  it('ignores a missing provider reference', () => {
    const missing = mapLagoEventToShadowPayment(succeededEvent({ invoice: { payment_status: 'succeeded', total_amount_cents: 2500 } }));
    assert.equal(missing.kind, 'ignored');
    assert.match(missing.reason ?? '', /provider-reference/);
    const numeric = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ lago_id: 123, id: undefined }) }));
    assert.equal(numeric.kind, 'ignored');
    const empty = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ lago_id: '' }) }));
    assert.equal(empty.kind, 'ignored', 'an empty lago_id is not a provider reference');
  });

  it('trims invoice.lago_id/invoice.id before using them as provider reference', () => {
    const spacedLagoId = mapLagoEventToShadowPayment(
      succeededEvent({ invoice: succeededInvoice({ lago_id: '  inv-spaced  ' }) }),
    );
    assert.equal(spacedLagoId.kind, 'mapped');
    assert.equal(spacedLagoId.candidate?.providerReference, 'inv-spaced', 'lago_id is trimmed');

    const spacedId = mapLagoEventToShadowPayment({
      invoice: {
        lago_id: '   ',
        id: '  inv-id-spaced ',
        payment_status: 'succeeded',
        total_amount_cents: 2500,
        currency: 'KES',
      },
    });
    assert.equal(spacedId.kind, 'mapped');
    assert.equal(spacedId.candidate?.providerReference, 'inv-id-spaced', 'a blank lago_id falls back to a trimmed invoice.id');
  });

  it('ignores missing, non-integer, string, and out-of-range amounts', () => {
    for (const amount of [undefined, null, '2500', 2500.5, 99, 100000001, Number.NaN]) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ total_amount_cents: amount }) }));
      assert.equal(result.kind, 'ignored', `amount ${String(amount)} must be ignored`);
      assert.match(result.reason ?? '', /invalid-amount/);
    }
  });

  it('requires explicit KES currency: missing currency is missing-currency and any other currency is unsupported', () => {
    const dollars = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: 'USD' }) }));
    assert.equal(dollars.kind, 'ignored');
    assert.match(dollars.reason ?? '', /unsupported-currency/);
    const absent = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: undefined }) }));
    assert.equal(absent.kind, 'ignored', 'absent currency is not defaulted to KES');
    assert.equal(absent.reason, 'missing-currency');
    assert.equal(absent.candidate, null);
    const noCurrencyField = mapLagoEventToShadowPayment({
      invoice: { lago_id: 'inv-no-currency', payment_status: 'succeeded', total_amount_cents: 2500 },
    });
    assert.equal(noCurrencyField.kind, 'ignored');
    assert.equal(noCurrencyField.reason, 'missing-currency');
    for (const missing of [null, '   ']) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: missing }) }));
      assert.equal(result.kind, 'ignored', `currency ${JSON.stringify(missing)} is missing`);
      assert.equal(result.reason, 'missing-currency');
    }
    const numeric = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: 123 }) }));
    assert.equal(numeric.kind, 'ignored');
    assert.equal(numeric.reason, 'unsupported-currency');
    const explicitLower = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ currency: ' kes ' }) }));
    assert.equal(explicitLower.kind, 'mapped', 'explicit KES is accepted case-insensitively after trimming');
    assert.equal(explicitLower.candidate?.currency, 'KES');
  });

  it('maps a real payment.succeeded event, preferring payment status, amount, currency and object payment_method over the invoice', () => {
    const result = mapLagoEventToShadowPayment({
      webhook_type: 'payment.succeeded',
      organization_id: 'org-1',
      invoice: {
        lago_id: 'inv-1',
        payment_status: 'pending',
        total_amount_cents: 9999,
        currency: 'USD',
        customer: { name: 'Alice Payer' },
      },
      payment: {
        lago_id: 'pay-1',
        lago_payable_id: 'inv-1',
        payable_type: 'Invoice',
        invoice_ids: ['inv-1'],
        payment_status: 'succeeded',
        amount_cents: 2500,
        amount_currency: 'KES',
        payment_method: {
          payment_provider_code: 'safaricom',
          payment_provider_name: 'M-Pesa',
          payment_provider_type: 'mpesa',
          provider_method_id: 'provider-method-1',
        },
      },
    });
    assert.equal(result.kind, 'mapped', 'payment.payment_status succeeded wins over invoice pending');
    assert.equal(result.candidate?.providerReference, 'inv-1', 'invoice lago_id remains the provider reference when an invoice is present');
    assert.equal(result.candidate?.status, 'succeeded');
    assert.equal(result.candidate?.amountMinor, 2500, 'payment.amount_cents is the actual amount and wins over invoice.total_amount_cents');
    assert.equal(result.candidate?.currency, 'KES', 'payment.amount_currency wins over invoice.currency');
    assert.equal(result.candidate?.method, 'mpesa', 'object payment_method maps to mpesa via its provider fields');
    assert.equal(result.candidate?.payerLabel, 'Alice Payer');
    assert.equal(result.candidate?.eventType, 'payment.succeeded');
  });

  it('prefers payment status/amount_currency when they block, and ignores a present-but-invalid payment amount_cents instead of falling back to the invoice amount', () => {
    const failedPayment = mapLagoEventToShadowPayment(succeededEvent({
      payment: { payment_status: 'failed', amount_cents: 2500, amount_currency: 'KES' },
    }));
    assert.equal(failedPayment.kind, 'ignored', 'payment.payment_status wins over a succeeded invoice status');
    assert.equal(failedPayment.reason, 'payment-not-succeeded');

    const dollarPayment = mapLagoEventToShadowPayment(succeededEvent({
      payment: { payment_status: 'succeeded', amount_cents: 2500, amount_currency: 'USD' },
    }));
    assert.equal(dollarPayment.kind, 'ignored', 'payment.amount_currency wins over invoice KES');
    assert.equal(dollarPayment.reason, 'unsupported-currency');

    for (const amountCents of [99, '2500', 2500.5]) {
      const result = mapLagoEventToShadowPayment(succeededEvent({
        payment: { payment_status: 'succeeded', amount_cents: amountCents, amount_currency: 'KES' },
      }));
      assert.equal(result.kind, 'ignored', `invalid payment amount_cents ${JSON.stringify(amountCents)} must not fall back to the invoice amount`);
      assert.equal(result.reason, 'invalid-amount');
      assert.equal(result.candidate, null);
    }
  });

  it('ignores a payment.succeeded event with a present-but-invalid payment.amount_cents even when the invoice total is valid (no shadow)', () => {
    for (const amountCents of [null, '2500', 0, 99, 2500.5, 100000001]) {
      const result = mapLagoEventToShadowPayment({
        webhook_type: 'payment.succeeded',
        organization_id: 'org-1',
        invoice: succeededInvoice(),
        payment: {
          payment_status: 'succeeded',
          amount_cents: amountCents,
          amount_currency: 'KES',
        },
      });
      assert.equal(result.kind, 'ignored', `present-but-invalid payment.amount_cents ${JSON.stringify(amountCents)} must not fall back to the valid invoice total`);
      assert.equal(result.reason, 'invalid-amount');
      assert.equal(result.candidate, null, 'no shadow candidate is produced');
      assert.equal(result.shadowPayment, null);
    }

    const fallback = mapLagoEventToShadowPayment({
      webhook_type: 'payment.succeeded',
      invoice: succeededInvoice(),
      payment: { payment_status: 'succeeded', amount_currency: 'KES' },
    });
    assert.equal(fallback.kind, 'mapped', 'a payment without amount_cents may use invoice.total_amount_cents');
    assert.equal(fallback.candidate?.amountMinor, 2500);
  });

  it('uses payment as the source via lago_payable_id when neither invoice nor payable exists, with payment amount/currency', () => {
    const result = mapLagoEventToShadowPayment({
      webhook_type: 'payment.succeeded',
      organization_id: 'org-2',
      payment: {
        lago_id: 'pay-own-id-must-not-be-the-reference',
        lago_payable_id: '  inv-from-payment-1  ',
        payable_type: 'Invoice',
        invoice_ids: ['inv-from-payment-1'],
        payment_status: 'succeeded',
        amount_cents: 3400,
        amount_currency: ' kes ',
        payment_method: {
          payment_provider_code: 'stripe',
          payment_provider_name: 'Stripe',
          payment_provider_type: 'card',
          provider_method_id: 'pm_123',
        },
      },
    });
    assert.equal(result.kind, 'mapped');
    assert.equal(result.candidate?.providerReference, 'inv-from-payment-1', 'provider reference is the trimmed lago_payable_id, not the payment lago_id');
    assert.equal(result.candidate?.amountMinor, 3400, 'amount comes from payment.amount_cents');
    assert.equal(result.candidate?.currency, 'KES', 'currency comes from payment.amount_currency');
    assert.equal(result.candidate?.method, 'card', 'an explicit card provider type maps to card');
    assert.equal(result.candidate?.payerLabel, null);
    assert.equal(result.candidate?.organizationId, 'org-2');
    assert.equal(result.candidate?.eventType, 'payment.succeeded');

    const absentPayableType = mapLagoEventToShadowPayment({
      payment: {
        lago_payable_id: 'inv-from-payment-2',
        payment_status: 'paid',
        amount_cents: 100,
        amount_currency: 'KES',
      },
    });
    assert.equal(absentPayableType.kind, 'mapped', 'an absent payable_type still allows payment as the source');
    assert.equal(absentPayableType.candidate?.providerReference, 'inv-from-payment-2');

    for (const payment of [
      { lago_payable_id: 'inv-subscription', payable_type: 'Subscription', payment_status: 'succeeded', amount_cents: 3400, amount_currency: 'KES' },
      { lago_payable_id: '   ', payable_type: 'Invoice', payment_status: 'succeeded', amount_cents: 3400, amount_currency: 'KES' },
      { lago_payable_id: 123, payment_status: 'succeeded', amount_cents: 3400, amount_currency: 'KES' },
    ]) {
      const blocked = mapLagoEventToShadowPayment({ payment });
      assert.equal(blocked.kind, 'ignored', `unusable payment source ${JSON.stringify(payment)} is ignored`);
      assert.equal(blocked.reason, 'missing-invoice');
    }
  });

  it('normalizes string payment methods (and object method/type fields) and leaves unknown strings null', () => {
    const stringCases: Array<[string, string]> = [
      ['mpesa', 'mpesa'],
      ['MPESA', 'mpesa'],
      ['m-pesa', 'mpesa'],
      ['m_pesa', 'mpesa'],
      [' M-Pesa ', 'mpesa'],
      ['card', 'card'],
      ['CARD', 'card'],
      ['creditcard', 'card'],
      ['credit_card', 'card'],
      ['Credit Card', 'card'],
      ['debitcard', 'card'],
      ['debit-card', 'card'],
    ];
    for (const [raw, expected] of stringCases) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: raw }) }));
      assert.equal(result.candidate?.method, expected, `string method ${JSON.stringify(raw)} normalizes to ${expected}`);
    }
    for (const raw of ['stripe', 'cash', 'unknown']) {
      const result = mapLagoEventToShadowPayment(succeededEvent({ invoice: succeededInvoice({ payment_method: raw }) }));
      assert.equal(result.candidate?.method, null, `unknown string method ${JSON.stringify(raw)} is never guessed`);
    }

    const objectMethod = mapLagoEventToShadowPayment(succeededEvent({
      invoice: succeededInvoice({ payment_method: { method: 'm_pesa' } }),
    }));
    assert.equal(objectMethod.candidate?.method, 'mpesa', 'object method/type string fields are inspected');
    const objectType = mapLagoEventToShadowPayment(succeededEvent({
      payment: {
        payment_status: 'succeeded',
        amount_cents: 2500,
        amount_currency: 'KES',
        payment_method: { type: 'credit-card' },
      },
    }));
    assert.equal(objectType.candidate?.method, 'card');
  });

  it('yields method null for an unknown provider payment_method object, so the shadow row is blocked from promotion', async () => {
    const event = {
      webhook_type: 'payment.succeeded',
      organization_id: 'org-1',
      invoice: succeededInvoice(),
      payment: {
        lago_payable_id: 'inv-1',
        payable_type: 'Invoice',
        invoice_ids: ['inv-1'],
        payment_status: 'succeeded',
        amount_cents: 2500,
        amount_currency: 'KES',
        payment_method: {
          payment_provider_code: 'stripe',
          payment_provider_name: 'Stripe',
          payment_provider_type: 'unknown',
          provider_method_id: 'pm_unknown',
        },
      },
    };
    const result = mapLagoEventToShadowPayment(event);
    assert.equal(result.kind, 'mapped', 'the payment itself is still a valid succeeded shadow candidate');
    assert.equal(result.candidate?.method, null, 'a stripe/unknown provider object is never guessed into a method');

    const bareStripe = mapLagoEventToShadowPayment(succeededEvent({
      payment: {
        payment_status: 'succeeded',
        amount_cents: 2500,
        amount_currency: 'KES',
        payment_method: { payment_provider_code: 'stripe', payment_provider_name: 'Stripe' },
      },
    }));
    assert.equal(bareStripe.candidate?.method, null, 'stripe alone (no clear type) does not imply card');

    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const payments = new MemoryPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', webhookType: 'payment.succeeded', payload: event });
    assert.deepEqual(await service.processPending(), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    const rows = await shadows.list(20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].method, null);

    const report = await new ShadowPromotionService(shadows, payments).reconcile();
    assert.equal(report.blocked, 1, 'a null-method shadow row is blocked from promotion');
    assert.equal(report.rows[0].category, 'blocked');
    assert.equal(report.rows[0].reason, 'missing-method');
  });
});

describe('shadow payments service (memory processor)', () => {
  it('processes a successful event into a shadow row and drains inbox pending', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.payment_succeeded', payload: succeededEvent() });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 1 });

    assert.deepEqual(await service.processPending(), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });

    const rows = await shadows.list(20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, 'lago');
    assert.equal(rows[0].providerReference, 'inv-1');
    assert.equal(rows[0].status, 'succeeded');
    assert.equal(rows[0].method, null);
    assert.equal(rows[0].amountMinor, 2500);
    assert.equal(rows[0].currency, 'KES');
    assert.equal(rows[0].payerLabel, 'Alice Payer');
    assert.equal(rows[0].organizationId, 'org-1');
    assert.equal(rows[0].eventType, 'invoice.payment_succeeded');
    assert.equal(rows[0].sourceWebhookId, 1);
    assert.equal(rows[0].promotedAt, null, 'a freshly stored shadow row is not promoted');
    assert.equal(rows[0].promotedPaymentId, null, 'a freshly stored shadow row has no promoted payment');
    assert.equal(rows[0].methodCorrectedAt, null, 'a freshly stored shadow row has no method correction');
    assert.equal(rows[0].methodCorrectedFrom, null, 'a freshly stored shadow row has no corrected-from method');
    assert.equal(rows[0].methodCorrectionNote, null, 'a freshly stored shadow row has no correction note');
    assert.match(rows[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.ok(!Number.isNaN(Date.parse(rows[0].createdAt)));
    assert.deepEqual(
      Object.keys(rows[0]).sort(),
      ['amountMinor', 'createdAt', 'currency', 'eventType', 'id', 'method', 'methodCorrectedAt', 'methodCorrectedFrom', 'methodCorrectionNote', 'organizationId', 'payerLabel', 'promotedAt', 'promotedPaymentId', 'provider', 'providerReference', 'sourceWebhookId', 'status'],
      'listed shadow rows expose allowlisted safe fields only',
    );
  });

  it('is idempotent: a second run claims nothing and stores no duplicate', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });

    assert.deepEqual(await service.processPending(20), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await service.processPending(20), { claimed: 0, stored: 0, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
  });

  it('counts a second inbox row for the same invoice as a duplicate, not a second shadow row', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });
    // A distinct inbox payload (different invoice number) carrying the
    // same lago_id: deduped by the shadow UNIQUE(provider, reference).
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ number: 'INV-OTHER' }) }),
    });
    assert.deepEqual(await inbox.stats(), { total: 2, pending: 2 });

    assert.deepEqual(await service.processPending(), { claimed: 2, stored: 1, duplicates: 1, ignored: 0, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    assert.deepEqual(await inbox.stats(), { total: 2, pending: 0 });
  });

  it('processes payment.payable events and produces no shadow output for ignored rows', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({
      provider: 'lago',
      payload: { payment: { payable: { lago_id: 'inv-payable-9', payment_status: 'paid', total_amount_cents: 500, currency: 'KES' } } },
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-pending', payment_status: 'pending' }) }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-failed', payment_status: 'failed' }) }),
    });
    await inbox.enqueue({ provider: 'lago', payload: { unrelated: true } });

    assert.deepEqual(await service.processPending(), { claimed: 4, stored: 1, duplicates: 0, ignored: 3, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    const rows = await shadows.list(20);
    assert.deepEqual(rows.map((row) => row.providerReference), ['inv-payable-9'], 'ignored pending/failed/missing-invoice rows produce no shadow output');
    assert.deepEqual(await inbox.stats(), { total: 4, pending: 0 }, 'ignored rows are still marked processed');
  });

  it('ignores rows whose invoice is missing an id, amount, or a supported currency', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: { payment_status: 'succeeded', total_amount_cents: 2500 } }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: { lago_id: 'inv-no-amount', payment_status: 'succeeded', currency: 'KES' } }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: { lago_id: 'inv-no-currency', payment_status: 'succeeded', total_amount_cents: 2500 } }),
    });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-usd', currency: 'USD' }) }),
    });

    assert.deepEqual(await service.processPending(), { claimed: 4, stored: 0, duplicates: 0, ignored: 4, errors: 0 });
    assert.deepEqual(await shadows.stats(), { total: 0 });
    assert.deepEqual(await shadows.list(20), []);
    assert.deepEqual(await inbox.stats(), { total: 4, pending: 0 });
  });

  it('never throws for an individual bad row: first insert failures leave rows pending for retry', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    shadows.insert = async () => { throw new Error('shadow store unavailable'); };
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });
    await inbox.enqueue({
      provider: 'lago',
      payload: succeededEvent({ invoice: succeededInvoice({ lago_id: 'inv-2' }) }),
    });

    const result = await service.processPending();
    assert.deepEqual(result, { claimed: 2, stored: 0, duplicates: 0, ignored: 0, errors: 2 });
    assert.deepEqual(
      await inbox.stats(),
      { total: 2, pending: 2 },
      'a first failure stays unprocessed (locked_at cleared, last_error set) instead of being marked processed and lost, so it can be retried',
    );
    assert.deepEqual(await shadows.stats(), { total: 0 });
  });

  it('transient failure then success stores the shadow row on retry', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const originalInsert = shadows.insert.bind(shadows);
    shadows.insert = async () => { throw new Error('shadow store unavailable'); };
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });

    assert.deepEqual(await service.processPending(), { claimed: 1, stored: 0, duplicates: 0, ignored: 0, errors: 1 });
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 1 }, 'the transiently failed row is pending again immediately (its lock was cleared)');
    assert.deepEqual(await shadows.stats(), { total: 0 });

    shadows.insert = originalInsert;
    assert.deepEqual(
      await service.processPending(),
      { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 },
      'the retry claims the same row again and stores the shadow payment',
    );
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
    assert.deepEqual(await shadows.stats(), { total: 1 });
    const rows = await shadows.list(20);
    assert.equal(rows[0].providerReference, 'inv-1');
    assert.equal(rows[0].amountMinor, 2500);
  });

  it('after 5 attempts a failing row becomes processed error and is not claimed again', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    shadows.insert = async () => { throw new Error('shadow store unavailable'); };
    const service = new ShadowPaymentsService(inbox, shadows);
    await inbox.enqueue({ provider: 'lago', payload: succeededEvent() });

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.deepEqual(
        await service.processPending(),
        { claimed: 1, stored: 0, duplicates: 0, ignored: 0, errors: 1 },
        `attempt ${attempt} is counted as before (result shape unchanged)`,
      );
      assert.deepEqual(
        await inbox.stats(),
        { total: 1, pending: 1 },
        `attempt ${attempt} (< 5) leaves the row unprocessed for retry`,
      );
    }

    assert.deepEqual(await service.processPending(), { claimed: 1, stored: 0, duplicates: 0, ignored: 0, errors: 1 });
    assert.deepEqual(
      await inbox.stats(),
      { total: 1, pending: 0 },
      'on attempt >= 5 the row is marked processed with processing_result error (last_error recorded)',
    );
    assert.deepEqual(await shadows.stats(), { total: 0 });
    assert.deepEqual(
      await service.processPending(),
      { claimed: 0, stored: 0, duplicates: 0, ignored: 0, errors: 0 },
      'an exhausted row is never claimed again',
    );
  });

  it('honors the limit and leaves the rest pending for a later run', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    const shadows = new MemoryShadowPaymentRepository();
    const service = new ShadowPaymentsService(inbox, shadows);
    for (const reference of ['inv-a', 'inv-b', 'inv-c']) {
      await inbox.enqueue({
        provider: 'lago',
        payload: succeededEvent({ invoice: succeededInvoice({ lago_id: reference }) }),
      });
    }
    assert.deepEqual(await service.processPending(2), { claimed: 2, stored: 2, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 1 });
    assert.deepEqual(await service.processPending(2), { claimed: 1, stored: 1, duplicates: 0, ignored: 0, errors: 0 });
    assert.deepEqual(await inbox.stats(), { total: 3, pending: 0 });
    assert.deepEqual(await shadows.stats(), { total: 3 });
  });
});

describe('shadow repositories and inbox claiming (PostgreSQL parameterization)', () => {
  const candidate = {
    provider: 'lago',
    providerReference: 'inv-1',
    status: 'succeeded' as const,
    method: null,
    amountMinor: 2500,
    currency: 'KES' as const,
    payerLabel: 'Alice Payer',
    organizationId: 'org-1',
    eventType: 'invoice.payment_succeeded',
    sourceWebhookId: 7,
  };

  it('inserts shadow rows with ON CONFLICT DO NOTHING and allowlisted list fields', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('INSERT INTO confetti_v2.shadow_payments')) return { rows: [{ id: values?.[0] }], rowCount: 1 };
        if (sql.includes('COUNT(*)')) return { rows: [{ total: 1 }], rowCount: 1 };
        if (sql.includes('FROM confetti_v2.shadow_payments')) {
          return {
            rows: [{
              id: '11111111-1111-4111-8111-111111111111', provider: 'lago', provider_reference: 'inv-1',
              status: 'succeeded', method: null, amount_minor: '2500', currency: 'KES',
              payer_label: 'Alice Payer', organization_id: 'org-1', event_type: 'invoice.payment_succeeded',
              source_webhook_id: '7', created_at: new Date().toISOString(), promoted_at: null, promoted_payment_id: null, payload: 'must-not-leak',
            }],
            rowCount: 1,
          };
        }
        return { rows: [] };
      },
    } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);

    const inserted = await repository.insert(candidate);
    assert.equal(inserted.duplicate, false);
    assert.equal(inserted.inserted, true);
    assert.ok(inserted.id);
    const insert = calls[0];
    assert.match(insert.sql, /INSERT INTO confetti_v2\.shadow_payments/);
    assert.match(insert.sql, /ON CONFLICT \(provider, provider_reference\) DO NOTHING/);
    assert.match(insert.sql, /RETURNING id/);
    assert.deepEqual(insert.values?.slice(1), ['lago', 'inv-1', 'succeeded', null, 2500, 'KES', 'Alice Payer', 'org-1', 'invoice.payment_succeeded', 7]);
    assert.ok(calls.every((call) => !call.sql.includes('inv-1')), 'values are parameterized, never interpolated');

    assert.deepEqual(await repository.stats(), { total: 1 });
    const rows = await repository.list(20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].providerReference, 'inv-1');
    assert.equal(rows[0].amountMinor, 2500);
    assert.equal(rows[0].sourceWebhookId, 7);
    assert.equal(rows[0].promotedAt, null);
    assert.equal(rows[0].promotedPaymentId, null);
    assert.match(calls.at(-1)?.sql ?? '', /promoted_at, promoted_payment_id/, 'list SELECT includes the promotion columns');
    assert.ok(!('payload' in rows[0]), 'list exposes allowlisted fields only');
    assert.match(calls.at(-1)?.sql ?? '', /ORDER BY created_at DESC/);
    assert.deepEqual(calls.at(-1)?.values, [20]);
  });

  it('reports a duplicate when the shadow insert returns no row', async () => {
    const fakePool = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);
    assert.deepEqual(await repository.insert(candidate), { id: null, duplicate: true, inserted: false });
  });

  it('claims pending inbox rows with SKIP LOCKED, stale-lock recovery, and attempts increment', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          return { rows: [{ id: 3, webhook_type: 'invoice.payment_succeeded', payload: { invoice: {} } }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const repository = new PostgresWebhookInboxRepository(fakePool);

    const claimed = await repository.claimPending(5);
    assert.deepEqual(claimed, [{ id: 3, webhookType: 'invoice.payment_succeeded', payload: { invoice: {} } }]);
    const claim = calls[0];
    assert.match(claim.sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(claim.sql, /processed_at IS NULL/);
    assert.match(claim.sql, /locked_at < now\(\) - interval '1 minute'/);
    assert.match(claim.sql, /attempts = attempts \+ 1/);
    assert.match(claim.sql, /locked_at = now\(\)/);
    assert.deepEqual(claim.values, [5]);

    await repository.markProcessed(3, 'mapped', null);
    const mark = calls.at(-1);
    assert.match(mark.sql, /UPDATE confetti_v2\.webhook_inbox/);
    assert.match(mark.sql, /processed_at = now\(\)/);
    assert.match(mark.sql, /processing_result = \$2/);
    assert.match(mark.sql, /last_error = \$3/);
    assert.deepEqual(mark.values, [3, 'mapped', null]);
  });

  it('markFailed keeps a row unprocessed for retry until attempt 5, which marks it processed error, with parameterized SQL', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const repository = new PostgresWebhookInboxRepository(fakePool);

    await repository.markFailed(3, 'shadow store unavailable');
    const call = calls.at(-1);
    assert.match(call?.sql ?? '', /UPDATE confetti_v2\.webhook_inbox/);
    assert.match(call?.sql ?? '', /locked_at = NULL/, 'the lock is cleared so the row can be retried immediately');
    assert.match(call?.sql ?? '', /last_error = \$2/, 'last_error records the failure');
    assert.match(call?.sql ?? '', /processed_at = CASE WHEN attempts >= \$3 THEN now\(\) ELSE processed_at END/, 'below 5 attempts the row stays unprocessed');
    assert.match(call?.sql ?? '', /processing_result = CASE WHEN attempts >= \$3 THEN 'error' ELSE processing_result END/, 'only on attempt >= 5 is the result the processed error outcome');
    assert.match(call?.sql ?? '', /WHERE id = \$1/);
    assert.deepEqual(call?.values, [3, 'shadow store unavailable', 5]);
    assert.ok(!(call?.sql ?? '').includes('shadow store unavailable'), 'the error is passed as a parameter, never interpolated');
  });

  it('memory inbox claim locks rows until marked processed', async () => {
    const inbox = new MemoryWebhookInboxRepository();
    await inbox.enqueue({ provider: 'lago', webhookType: 'invoice.created', payload: { a: 1 } });
    const first = await inbox.claimPending(20);
    assert.deepEqual(first, [{ id: 1, webhookType: 'invoice.created', payload: { a: 1 } }]);
    assert.deepEqual(await inbox.claimPending(20), [], 'a freshly locked row is not reclaimed');
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 1 });
    await inbox.markProcessed(1, 'ignored', 'some-reason');
    assert.deepEqual(await inbox.stats(), { total: 1, pending: 0 });
    assert.deepEqual(await inbox.claimPending(20), [], 'a processed row is never claimed again');
  });
});

describe('shadow payments migration 003', () => {
  it('creates the separate shadow table and the inbox processing columns, additively', async () => {
    const sql = await readFile(new URL('../../../database/migrations/003_shadow_payments.sql', import.meta.url), 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS confetti_v2\.shadow_payments/);
    assert.match(sql, /provider_reference text NOT NULL/);
    assert.match(sql, /status text NOT NULL CHECK \(status IN \('succeeded'\)\)/);
    assert.match(sql, /amount_minor bigint NOT NULL CHECK \(amount_minor BETWEEN 100 AND 100000000\)/);
    assert.match(sql, /currency char\(3\) NOT NULL DEFAULT 'KES' CHECK \(currency = 'KES'\)/);
    assert.match(sql, /source_webhook_id bigint REFERENCES confetti_v2\.webhook_inbox\(id\) ON DELETE SET NULL/);
    assert.match(sql, /UNIQUE\(provider, provider_reference\)/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS shadow_payments_created_at_idx/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS last_error text/);
    assert.match(sql, /ALTER TABLE confetti_v2\.webhook_inbox ADD COLUMN IF NOT EXISTS processing_result text/);
  });
});

describe('shadow promotion fields', () => {
  it('memory repository get() and markPromoted() round-trip the promoted fields', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const inserted = await shadows.insert(candidateForPromotion());
    const insertedId = inserted.id;
    assert.ok(insertedId);
    const before = await shadows.get(insertedId);
    assert.equal(before?.id, inserted.id);
    assert.equal(before?.providerReference, 'inv-promote-1');
    assert.equal(before?.promotedAt, null);
    assert.equal(before?.promotedPaymentId, null);
    assert.equal(await shadows.get('missing-id'), null);

    const paymentId = '44444444-4444-4444-8444-444444444444';
    const marked = await shadows.markPromoted(insertedId, paymentId, 'mpesa');
    assert.equal(marked?.promotedPaymentId, paymentId);
    assert.ok(marked?.promotedAt && !Number.isNaN(Date.parse(marked.promotedAt)), 'markPromoted stamps promotedAt');
    const after = await shadows.get(insertedId);
    assert.equal(after?.promotedPaymentId, paymentId);
    assert.equal(after?.promotedAt, marked?.promotedAt);
    assert.equal((await shadows.list(20))[0].promotedPaymentId, paymentId, 'listed rows expose the promotion link');
    assert.equal(await shadows.markPromoted('missing-id', paymentId, 'mpesa'), null);
  });

  it('PostgreSQL get() and markPromoted() use parameterized SQL and map promoted fields', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const baseRow = {
      id: '55555555-5555-4555-8555-555555555555', provider: 'lago', provider_reference: 'inv-promote-2',
      status: 'succeeded', method: 'mpesa', amount_minor: '3000', currency: 'KES',
      payer_label: 'Alice Payer', organization_id: 'org-1', event_type: 'invoice.payment_succeeded',
      source_webhook_id: '7', created_at: new Date().toISOString(), promoted_at: null, promoted_payment_id: null,
    };
    const fakePool = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('UPDATE confetti_v2.shadow_payments')) {
          return { rows: [{ ...baseRow, promoted_at: new Date().toISOString(), promoted_payment_id: values?.[1] }], rowCount: 1 };
        }
        if (sql.includes('FROM confetti_v2.shadow_payments')) return { rows: [baseRow], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    } as never;
    const repository = new PostgresShadowPaymentRepository(fakePool);

    const fetched = await repository.get(baseRow.id);
    assert.equal(fetched?.providerReference, 'inv-promote-2');
    assert.equal(fetched?.promotedAt, null);
    assert.equal(fetched?.promotedPaymentId, null);
    const getCall = calls.at(-1);
    assert.match(getCall?.sql ?? '', /WHERE id = \$1/);
    assert.deepEqual(getCall?.values, [baseRow.id]);
    assert.match(getCall?.sql ?? '', /promoted_at, promoted_payment_id/);
    assert.ok(!(getCall?.sql ?? '').includes(baseRow.id), 'get() passes the id as a parameter');

    const paymentId = '66666666-6666-4666-8666-666666666666';
    const marked = await repository.markPromoted(baseRow.id, paymentId, 'mpesa');
    assert.equal(marked?.promotedPaymentId, paymentId);
    assert.ok(marked?.promotedAt && !Number.isNaN(Date.parse(marked.promotedAt)));
    const markCall = calls.at(-1);
    assert.match(markCall?.sql ?? '', /UPDATE confetti_v2\.shadow_payments/);
    assert.match(markCall?.sql ?? '', /promoted_at = now\(\)/);
    assert.match(markCall?.sql ?? '', /promoted_payment_id = \$2/);
    assert.match(markCall?.sql ?? '', /WHERE id = \$1 AND method = \$3/);
    assert.deepEqual(markCall?.values, [baseRow.id, paymentId, 'mpesa']);
    assert.ok(!(markCall?.sql ?? '').includes(paymentId), 'markPromoted passes values as parameters');
    assert.ok(!(markCall?.sql ?? '').includes('mpesa'), 'expectedMethod is passed as a parameter, never interpolated');
  });

  it('memory markPromoted returns null when the method changed from the expected method', async () => {
    const shadows = new MemoryShadowPaymentRepository();
    const inserted = await shadows.insert(candidateForPromotion());
    const insertedId = inserted.id;
    assert.ok(insertedId);
    const paymentId = '77777777-7777-4777-8777-777777777777';

    assert.equal(await shadows.markPromoted(insertedId, paymentId, 'card'), null, 'a mismatched expected method updates nothing');

    const corrected = await shadows.correctMethod(insertedId, 'card', 'operator verified card');
    assert.equal(corrected?.method, 'card', 'setup: the method changed after the promotion snapshot');

    assert.equal(await shadows.markPromoted(insertedId, paymentId, 'mpesa'), null, 'the stale expected method no longer matches');
    const unchanged = await shadows.get(insertedId);
    assert.equal(unchanged?.method, 'card');
    assert.equal(unchanged?.promotedAt, null, 'a guarded-out markPromoted stamps nothing');
    assert.equal(unchanged?.promotedPaymentId, null);

    const marked = await shadows.markPromoted(insertedId, paymentId, 'card');
    assert.equal(marked?.promotedPaymentId, paymentId, 'the current expected method marks promoted');
    assert.ok(marked?.promotedAt && !Number.isNaN(Date.parse(marked.promotedAt)));
  });

  it('PostgreSQL markPromoted guards on the expected method with parameterized SQL and returns null on no match', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const repository = new PostgresShadowPaymentRepository({
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 0 };
      },
    } as never);
    const paymentId = '88888888-8888-4888-8888-888888888888';

    const marked = await repository.markPromoted('55555555-5555-4555-8555-555555555555', paymentId, 'mpesa');
    assert.equal(marked, null, 'a guarded update matching no row (method changed concurrently) returns null');
    const markCall = calls.at(-1);
    assert.match(markCall?.sql ?? '', /UPDATE confetti_v2\.shadow_payments/);
    assert.match(markCall?.sql ?? '', /promoted_at = now\(\), promoted_payment_id = \$2/);
    assert.match(markCall?.sql ?? '', /WHERE id = \$1 AND method = \$3/, 'the update is guarded by id and the expected method');
    assert.deepEqual(markCall?.values, ['55555555-5555-4555-8555-555555555555', paymentId, 'mpesa']);
    assert.ok(!(markCall?.sql ?? '').includes(paymentId), 'payment id is passed as a parameter, never interpolated');
    assert.ok(!(markCall?.sql ?? '').includes('mpesa'), 'expected method is passed as a parameter, never interpolated');
  });
});

function candidateForPromotion() {
  return {
    provider: 'lago',
    providerReference: 'inv-promote-1',
    status: 'succeeded' as const,
    method: 'mpesa',
    amountMinor: 3000,
    currency: 'KES' as const,
    payerLabel: 'Alice Payer',
    organizationId: 'org-1',
    eventType: 'invoice.payment_succeeded',
    sourceWebhookId: 9,
  };
}

describe('shadow promotion migration 004', () => {
  it('adds promoted_at and promoted_payment_id additively with a promoted_at index', async () => {
    const sql = await readFile(new URL('../../../database/migrations/004_shadow_promotion.sql', import.meta.url), 'utf8');
    assert.match(sql, /ALTER TABLE confetti_v2\.shadow_payments ADD COLUMN IF NOT EXISTS promoted_at timestamptz/);
    assert.match(sql, /promoted_payment_id uuid REFERENCES confetti_v2\.payments\(id\) ON DELETE SET NULL/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS shadow_payments_promoted_at_idx ON confetti_v2\.shadow_payments \(promoted_at\)/);
  });
});

describe('shadow method correction migration 005', () => {
  it('adds the method correction audit columns additively', async () => {
    const sql = await readFile(new URL('../../../database/migrations/005_shadow_method_correction.sql', import.meta.url), 'utf8');
    assert.match(sql, /ALTER TABLE confetti_v2\.shadow_payments ADD COLUMN IF NOT EXISTS method_corrected_at timestamptz/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS method_corrected_from text/);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS method_correction_note text/);
  });
});
