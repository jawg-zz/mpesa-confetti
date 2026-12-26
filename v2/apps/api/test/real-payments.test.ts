import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPaymentRepository } from '../src/payments/memory.repository';
import { PaymentEvents } from '../src/payments/events';
import {
  RealPaymentsService,
  validateLegacyPayInput,
  type RealPaymentGateway,
} from '../src/payments/real-payments.service';

// module.ts resolves trusted-proxy hops at import; give tests an explicit valid default.
if (!process.env.CONFETTI_V2_TRUST_PROXY_HOPS) process.env.CONFETTI_V2_TRUST_PROXY_HOPS = '1';

function httpStatus(error: unknown): number {
  const candidate = error as { getStatus?: () => number; status?: number };
  return typeof candidate.getStatus === 'function' ? candidate.getStatus() : (candidate.status ?? 0);
}

function errorCode(error: unknown): string {
  const candidate = error as { getResponse?: () => unknown; response?: unknown };
  const response = (typeof candidate.getResponse === 'function' ? candidate.getResponse() : candidate.response) as { error?: unknown } | undefined;
  return typeof response?.error === 'string' ? response.error : '';
}

/** Fake Lago gateway: unique invoice per initiation, mutable read-back status. */
class FakeGateway implements RealPaymentGateway {
  invoiceCounter = 0;
  status: string = 'finalized';
  failNext = false;
  customerName: string | null = null;
  nestedPaymentDetails = false;
  calls: Array<{ method: string; args: unknown[] }> = [];

  configured() { return true; }

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error('lago exploded'), { status: 502, code: 'upstream_down' });
    }
  }

  async ensureCustomer(phone: string) {
    this.record('ensureCustomer', [phone]);
    return { lago_id: 'cus-1', external_id: `confetti-${phone}` };
  }
  async ensureCardCustomer(email: string) {
    this.record('ensureCardCustomer', [email]);
    return { lago_id: 'cus-2', external_id: 'confetti-card-hash' };
  }
  async ensureAddOn() {
    this.record('ensureAddOn', []);
    return { code: 'confetti-payment' };
  }
  async createInvoice(externalCustomerId: string, amountMinor: number) {
    this.record('createInvoice', [externalCustomerId, amountMinor]);
    this.invoiceCounter += 1;
    const n = this.invoiceCounter;
    return {
      lago_id: `inv-${n}`,
      number: `INV-${n}`,
      status: this.status,
      total_amount_cents: amountMinor,
      currency: 'KES',
      customer: { phone: '254798765432' },
    };
  }
  async requestPayment(invoiceId: string) {
    this.record('requestPayment', [invoiceId]);
    if (this.nestedPaymentDetails) {
      return { invoice_payment_details: { payment_url: `https://pay.example.test/${invoiceId}` } };
    }
    return { payment_url: `https://pay.example.test/${invoiceId}` };
  }
  async getInvoice(invoiceId: string) {
    this.record('getInvoice', [invoiceId]);
    return {
      lago_id: invoiceId,
      number: invoiceId.replace('inv-', 'INV-'),
      status: this.status,
      payment_status: this.status,
      total_amount_cents: 25000,
      currency: 'KES',
      customer: { ...(this.customerName ? { name: this.customerName } : {}), phone: '254798765432', payment_method: 'mpesa' },
      payment_method: 'mpesa',
    };
  }
  async listInvoices() {
    this.record('listInvoices', []);
    return [];
  }
}

function capturingEvents() {
  const published: unknown[] = [];
  const events = { publish: (payment: unknown) => { published.push(payment); } } as unknown as PaymentEvents;
  return { events, published };
}

function allowingLimiter() {
  const keys: string[] = [];
  return {
    keys,
    limiter: {
      backend: 'memory' as const,
      tryAcquire: async (key: string | undefined | null) => {
        keys.push(String(key));
        return { allowed: true, retryAfterSeconds: 0 };
      },
    },
  };
}

function limitedLimiter(maxAllowed: number) {
  const keys: string[] = [];
  let count = 0;
  return {
    keys,
    limiter: {
      backend: 'memory' as const,
      tryAcquire: async (key: string | undefined | null) => {
        keys.push(String(key));
        count += 1;
        return count <= maxAllowed
          ? { allowed: true, retryAfterSeconds: 0 }
          : { allowed: false, retryAfterSeconds: 42 };
      },
    },
  };
}

function makeService(env: Record<string, string | undefined>, gateway = new FakeGateway()) {
  const payments = new MemoryPaymentRepository();
  const { events, published } = capturingEvents();
  const { limiter, keys } = allowingLimiter();
  const service = new RealPaymentsService(payments, events, gateway, limiter as never, { env });
  return { service, payments, gateway, published, keys };
}

const enabledEnv = { CONFETTI_V2_REAL_PAYMENTS: 'true', MPESA_SHORTCODE: '615395' };

describe('validateLegacyPayInput', () => {
  it('normalizes whole-KES amounts and legacy phone forms', () => {
    const mpesa = validateLegacyPayInput({ method: 'mpesa', amount: 250, phone: '0712345678' });
    assert.equal(mpesa.method, 'mpesa');
    assert.equal(mpesa.amountKes, 250);
    assert.equal(mpesa.amountMinor, 25000);
    assert.equal(mpesa.phone, '254712345678');
    assert.equal(mpesa.payerLabel, '+254 7••• •••678');

    const card = validateLegacyPayInput({ method: 'card', amount: '150000', email: '  Person@Example.Test ' });
    assert.equal(card.method, 'card');
    assert.equal(card.amountMinor, 15_000_000);
    assert.equal(card.email, 'person@example.test');
  });

  it('rejects out-of-range/fractional amounts and invalid contacts', () => {
    const bad: unknown[] = [
      null, 'nope', [],
      { method: 'mpesa', amount: 0, phone: '0712345678' },
      { method: 'mpesa', amount: 150001, phone: '0712345678' },
      { method: 'mpesa', amount: 10.5, phone: '0712345678' },
      { method: 'mpesa', amount: 100, phone: '123' },
      { method: 'mpesa', amount: 100 },
      { method: 'card', amount: 100, email: 'not-an-email' },
      { method: 'cash', amount: 100, phone: '0712345678' },
      { amount: 100, phone: '0712345678' },
    ];
    for (const input of bad) {
      assert.throws(() => validateLegacyPayInput(input), (error: unknown) => httpStatus(error) === 400);
    }
  });
});

describe('RealPaymentsService gate', () => {
  it('404s initiation and polling when real payments are disabled', async () => {
    const { service, gateway } = makeService({ CONFETTI_V2_REAL_PAYMENTS: 'false' });
    await assert.rejects(
      () => service.initiatePay({ method: 'mpesa', amount: 100, phone: '0712345678' }, 'client-1'),
      (error: unknown) => httpStatus(error) === 404 && errorCode(error) === 'real-payments-disabled',
    );
    await assert.rejects(
      () => service.pollPay('inv-1'),
      (error: unknown) => httpStatus(error) === 404 && errorCode(error) === 'real-payments-disabled',
    );
    assert.equal(gateway.calls.length, 0, 'no gateway calls while disabled');
  });
});

describe('RealPaymentsService.initiatePay', () => {
  it('creates customer/add-on/invoice/payment request, a live pending payment, SSE, and the legacy payload', async () => {
    const { service, payments, gateway, published, keys } = makeService({ ...enabledEnv });
    const result = await service.initiatePay({ method: 'mpesa', amount: 250, phone: '07 1234 5678' }, 'client-1');
    assert.deepEqual(result, {
      checkoutRequestID: 'inv-1',
      method: 'mpesa',
      paybill: '615395',
      accountReference: 'INV-1',
      customerMessage: 'Check your phone and enter your M-Pesa PIN to complete payment.',
      paymentUrl: 'https://pay.example.test/inv-1',
    });
    assert.deepEqual(keys, ['pay:client-1']);
    assert.deepEqual(gateway.calls.map((c) => c.method), ['ensureCustomer', 'ensureAddOn', 'createInvoice', 'requestPayment']);
    assert.deepEqual(gateway.calls[0].args, ['254712345678']);
    assert.deepEqual(gateway.calls[2].args, ['confetti-254712345678', 25000]);

    const rows = await payments.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].isSimulated, false);
    assert.equal(rows[0].amountMinor, 25000);
    assert.equal(rows[0].payerLabel, '+254 7••• •••678');
    assert.equal((await payments.findByProviderReference('inv-1'))?.id, rows[0].id);
    assert.equal(published.length, 1);
  });

  it('uses the card path with a normalized email and null paybill when MPESA_SHORTCODE is unset', async () => {
    const { service, gateway } = makeService({ CONFETTI_V2_REAL_PAYMENTS: 'true' });
    const result = await service.initiatePay({ method: 'card', amount: 100, email: 'Person@Example.Test' }, 'client-2');
    assert.equal(result.method, 'card');
    assert.equal(result.paybill, null);
    assert.deepEqual(gateway.calls[0], { method: 'ensureCardCustomer', args: ['person@example.test'] });
  });

  it('rate-limits initiation under pay:<clientKey> with 429', async () => {
    const payments = new MemoryPaymentRepository();
    const { events } = capturingEvents();
    const gateway = new FakeGateway();
    const { limiter, keys } = limitedLimiter(2);
    const service = new RealPaymentsService(payments, events, gateway, limiter as never, { env: { ...enabledEnv } });
    await service.initiatePay({ method: 'mpesa', amount: 100, phone: '0712345678' }, 'client-9');
    await service.initiatePay({ method: 'mpesa', amount: 100, phone: '0712345678' }, 'client-9');
    await assert.rejects(
      () => service.initiatePay({ method: 'mpesa', amount: 100, phone: '0712345678' }, 'client-9'),
      (error: unknown) => {
        assert.equal(httpStatus(error), 429);
        assert.equal(errorCode(error), 'pay-rate-limited');
        assert.equal((error as { retryAfterSeconds?: number }).retryAfterSeconds, 42);
        return true;
      },
    );
    assert.deepEqual(keys, ['pay:client-9', 'pay:client-9', 'pay:client-9']);
    assert.equal((await payments.list()).length, 2, 'blocked attempt creates no payment');
  });

  it('maps gateway failures during initiation to 502', async () => {
    const { service } = makeService({ ...enabledEnv });
    const gateway = new FakeGateway();
    gateway.failNext = true;
    const failing = new RealPaymentsService(new MemoryPaymentRepository(), capturingEvents().events, gateway, allowingLimiter().limiter as never, { env: { ...enabledEnv } });
    void service;
    await assert.rejects(
      () => failing.initiatePay({ method: 'mpesa', amount: 100, phone: '0712345678' }, 'client-1'),
      (error: unknown) => httpStatus(error) === 502 && errorCode(error) === 'lago-gateway-error',
    );
  });
});

describe('RealPaymentsService.pollPay', () => {
  it('stays pending until the invoice reports paid, then confirms the same live payment once', async () => {
    const { service, payments, gateway, published } = makeService({ ...enabledEnv });
    await service.initiatePay({ method: 'mpesa', amount: 250, phone: '0712345678' }, 'client-1');
    gateway.status = 'finalized';
    const pending = await service.pollPay('inv-1');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.checkoutRequestID, 'inv-1');
    assert.equal(pending.amount, 250);
    assert.equal((await payments.findByProviderReference('inv-1'))?.status, 'pending');
    assert.equal(published.length, 1, 'pending poll publishes nothing new');

    gateway.status = 'paid';
    const confirmed = await service.pollPay('inv-1');
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.method, 'mpesa');
    assert.equal(confirmed.amountMinor, 25000);
    const live = await payments.findByProviderReference('inv-1');
    assert.equal(live?.status, 'succeeded');
    assert.equal(live?.isSimulated, false);
    assert.equal((await payments.list()).length, 1, 'poll converges the pending row instead of duplicating');
    assert.equal(published.length, 2);

    const again = await service.pollPay('inv-1');
    assert.equal(again.status, 'confirmed');
    assert.equal(published.length, 2, 'repeat confirmed poll is a no-op for SSE');
    assert.equal((await payments.list()).length, 1);
  });

  it('creates a succeeded live payment for an unknown invoice, inferring method/payer when clear', async () => {
    const { service, payments, gateway } = makeService({ ...enabledEnv });
    gateway.status = 'succeeded';
    const result = await service.pollPay('inv-unknown');
    assert.equal(result.status, 'confirmed');
    assert.equal(result.method, 'mpesa');
    const live = await payments.findByProviderReference('inv-unknown');
    assert.equal(live?.status, 'succeeded');
    assert.equal(live?.isSimulated, false);
    assert.equal(live?.amountMinor, 25000);
    assert.equal(live?.payerLabel, '+254 7••• •••432');
  });

  it('supports invoice_payment_details.payment_url and masks an M-Pesa-named payer on poll', async () => {
    const { service, payments, gateway } = makeService({ ...enabledEnv });
    gateway.nestedPaymentDetails = true;
    const initiated = await service.initiatePay({ method: 'mpesa', amount: 250, phone: '0712345678' }, 'client-1');
    assert.equal(initiated.paymentUrl, 'https://pay.example.test/inv-1');

    const fresh = makeService({ ...enabledEnv });
    fresh.gateway.status = 'succeeded';
    fresh.gateway.customerName = 'M-Pesa 254798765432';
    const polled = await fresh.service.pollPay('inv-raw-name');
    assert.equal(polled.status, 'confirmed');
    const live = await fresh.payments.findByProviderReference('inv-raw-name');
    assert.equal(live?.payerLabel, '+254 7••• •••432');
    assert.ok(!JSON.stringify(live).includes('254798765432'));
  });

  it('records failed then allows a later succeeded correction', async () => {
    const { service, payments, gateway } = makeService({ ...enabledEnv });
    await service.initiatePay({ method: 'mpesa', amount: 250, phone: '0712345678' }, 'client-1');
    gateway.status = 'failed';
    assert.equal((await service.pollPay('inv-1')).status, 'failed');
    assert.equal((await payments.findByProviderReference('inv-1'))?.status, 'failed');
    gateway.status = 'succeeded';
    assert.equal((await service.pollPay('inv-1')).status, 'confirmed');
    assert.equal((await payments.findByProviderReference('inv-1'))?.status, 'succeeded');
    gateway.status = 'failed';
    await service.pollPay('inv-1');
    assert.equal((await payments.findByProviderReference('inv-1'))?.status, 'succeeded', 'succeeded never regresses');
    assert.equal((await payments.list()).length, 1);
  });

  it('maps Lago read failures to 502', async () => {
    const { service, gateway } = makeService({ ...enabledEnv });
    gateway.failNext = true;
    await assert.rejects(
      () => service.pollPay('inv-1'),
      (error: unknown) => httpStatus(error) === 502 && errorCode(error) === 'lago-gateway-error',
    );
  });
});

describe('PayController (module wiring, dynamic import)', () => {
  it('sets Retry-After on a rate-limited initiation and delegates polling', async () => {
    const savedStorage = process.env.CONFETTI_V2_STORAGE;
    process.env.CONFETTI_V2_STORAGE = 'memory';
    try {
      const { PayController } = await import('../src/module');
      const payments = new MemoryPaymentRepository();
      const { events } = capturingEvents();
      const gateway = new FakeGateway();
      const { limiter } = limitedLimiter(0);
      const service = new RealPaymentsService(payments, events, gateway, limiter as never, { env: { ...enabledEnv } });
      const controller = new PayController(service);
      const headers = new Map<string, string>();
      await assert.rejects(
        () => controller.initiate({ method: 'mpesa', amount: 100, phone: '0712345678' }, { ip: '203.0.113.9', headers: {} } as never, { setHeader: (name: string, value: string) => headers.set(name, value) } as never),
        (error: unknown) => httpStatus(error) === 429,
      );
      assert.equal(headers.get('Retry-After'), '42');

      const allowing = allowingLimiter();
      const okService = new RealPaymentsService(payments, events, gateway, allowing.limiter as never, { env: { ...enabledEnv } });
      const okController = new PayController(okService);
      gateway.status = 'finalized';
      const created = await okController.initiate({ method: 'mpesa', amount: 250, phone: '0712345678' }, { ip: '203.0.113.9', headers: {} } as never, { setHeader: () => undefined } as never);
      assert.equal((created as { checkoutRequestID: string }).checkoutRequestID, 'inv-1');
      assert.equal((await okController.poll('inv-1')).status, 'pending');
    } finally {
      if (savedStorage === undefined) delete process.env.CONFETTI_V2_STORAGE;
      else process.env.CONFETTI_V2_STORAGE = savedStorage;
    }
  });

  it('rejects initiation through the controller when real payments are disabled', async () => {
    const savedStorage = process.env.CONFETTI_V2_STORAGE;
    process.env.CONFETTI_V2_STORAGE = 'memory';
    try {
      const { PayController } = await import('../src/module');
      const service = new RealPaymentsService(new MemoryPaymentRepository(), capturingEvents().events, new FakeGateway(), allowingLimiter().limiter as never, { env: { CONFETTI_V2_REAL_PAYMENTS: 'false' } });
      const controller = new PayController(service);
      await assert.rejects(
        () => controller.initiate({ method: 'mpesa', amount: 100, phone: '0712345678' }, { ip: '1.2.3.4', headers: {} } as never, { setHeader: () => undefined } as never),
        (error: unknown) => httpStatus(error) === 404 && errorCode(error) === 'real-payments-disabled',
      );
    } finally {
      if (savedStorage === undefined) delete process.env.CONFETTI_V2_STORAGE;
      else process.env.CONFETTI_V2_STORAGE = savedStorage;
    }
  });
});

describe('ConfigController (module wiring, dynamic import)', () => {
  it('returns public merchant/paybill config with realPayments/sandbox flags and no secrets', async () => {
    const saved = {
      storage: process.env.CONFETTI_V2_STORAGE,
      merchant: process.env.MERCHANT_NAME,
      paybill: process.env.MPESA_SHORTCODE,
      real: process.env.CONFETTI_V2_REAL_PAYMENTS,
    };
    process.env.CONFETTI_V2_STORAGE = 'memory';
    try {
      const { ConfigController } = await import('../src/module');
      const controller = new ConfigController();
      delete process.env.MERCHANT_NAME;
      delete process.env.MPESA_SHORTCODE;
      process.env.CONFETTI_V2_REAL_PAYMENTS = 'true';
      assert.deepEqual(controller.config(), { merchant: 'Spidmax', paybill: '615395', realPayments: true, sandbox: false });
      process.env.MERCHANT_NAME = 'Acme Shop';
      process.env.MPESA_SHORTCODE = '123456';
      process.env.CONFETTI_V2_REAL_PAYMENTS = 'false';
      assert.deepEqual(controller.config(), { merchant: 'Acme Shop', paybill: '123456', realPayments: false, sandbox: true });
    } finally {
      if (saved.storage === undefined) delete process.env.CONFETTI_V2_STORAGE; else process.env.CONFETTI_V2_STORAGE = saved.storage;
      if (saved.merchant === undefined) delete process.env.MERCHANT_NAME; else process.env.MERCHANT_NAME = saved.merchant;
      if (saved.paybill === undefined) delete process.env.MPESA_SHORTCODE; else process.env.MPESA_SHORTCODE = saved.paybill;
      if (saved.real === undefined) delete process.env.CONFETTI_V2_REAL_PAYMENTS; else process.env.CONFETTI_V2_REAL_PAYMENTS = saved.real;
    }
  });
});

// PaymentEvents is imported for the type-level contract above.
void PaymentEvents;
