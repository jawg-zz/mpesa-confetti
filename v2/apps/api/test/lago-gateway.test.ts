import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  LagoGatewayClient,
  LagoGatewayError,
  cardCustomerExternalId,
  maskPhone,
  normalizeLagoBaseUrl,
  normalizeMpesaPhone,
  payerLabelFromInvoice,
  type LagoFetchImpl,
} from '../src/payments/lago-gateway.client';

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody?: string;
  hasSignal: boolean;
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

/** Fake fetch: records calls, delegates to a handler by (url, init). */
function fakeFetch(handler: (call: CapturedCall) => unknown) {
  const calls: CapturedCall[] = [];
  const fetchImpl: LagoFetchImpl = async (url, init) => {
    const call: CapturedCall = {
      url,
      method: init?.method ?? 'GET',
      headers: init?.headers ?? {},
      body: init?.body ? JSON.parse(init.body) : undefined,
      rawBody: init?.body,
      hasSignal: Boolean(init?.signal),
    };
    calls.push(call);
    return handler(call) as never;
  };
  return { calls, fetchImpl };
}

const API_KEY = 'lago-test-key-should-never-be-printed-0123456789';

describe('normalizeLagoBaseUrl', () => {
  it('strips trailing slashes and a trailing /api segment', () => {
    assert.equal(normalizeLagoBaseUrl('https://api-pay.spidmax.win/api/'), 'https://api-pay.spidmax.win');
    assert.equal(normalizeLagoBaseUrl('https://api-pay.spidmax.win/api'), 'https://api-pay.spidmax.win');
    assert.equal(normalizeLagoBaseUrl('https://gateway.example.test///'), 'https://gateway.example.test');
    assert.equal(normalizeLagoBaseUrl('https://gateway.example.test/api/v1/'), 'https://gateway.example.test/api/v1');
    assert.equal(normalizeLagoBaseUrl(undefined), 'https://api-pay.spidmax.win');
    assert.equal(normalizeLagoBaseUrl(''), 'https://api-pay.spidmax.win');
  });
});

describe('phone/email pure validators', () => {
  it('normalizes legacy M-Pesa phone forms to canonical 254...', () => {
    for (const input of ['0712345678', '+254712345678', '254712345678', '712345678', '07 1234 5678', '+254 712-345-678']) {
      assert.equal(normalizeMpesaPhone(input), '254712345678', input);
    }
    assert.equal(normalizeMpesaPhone('0112345678'), '254112345678');
    assert.equal(normalizeMpesaPhone('112345678'), '254112345678');
    for (const bad of ['0201234567', '071234567', '07123456789', 'abcdefghij', '', 254712345678, null, undefined]) {
      assert.equal(normalizeMpesaPhone(bad as never), null, String(bad));
    }
  });

  it('masks phones and hashes card emails into stable external ids', () => {
    assert.equal(maskPhone('0712345678'), '+254 7••• •••678');
    assert.equal(maskPhone('nope'), null);
    const externalId = cardCustomerExternalId('  Alice@Example.Test ');
    const expectedHash = createHash('sha256').update('alice@example.test').digest('hex').slice(0, 16);
    assert.equal(externalId, `confetti-card-${expectedHash}`);
    assert.equal(externalId?.length, 'confetti-card-'.length + 16);
    assert.equal(externalId, cardCustomerExternalId('alice@example.test'));
    assert.ok(!externalId?.includes('alice'));
    assert.equal(cardCustomerExternalId('not-an-email'), null);
  });
});

describe('LagoGatewayClient', () => {
  it('reports configured() from the API key and never echoes the key', async () => {
    const { fetchImpl } = fakeFetch(() => jsonResponse(200, {}));
    assert.equal(new LagoGatewayClient({ apiKey: API_KEY, fetchImpl }).configured(), true);
    assert.equal(new LagoGatewayClient({ fetchImpl, env: {} }).configured(), false);
    const unconfigured = new LagoGatewayClient({ fetchImpl, env: {} });
    await assert.rejects(() => unconfigured.ensureAddOn(), (error: unknown) => {
      assert.ok(error instanceof LagoGatewayError);
      assert.equal((error as LagoGatewayError).code, 'lago-not-configured');
      return true;
    });
  });

  it('ensureCustomer posts the legacy M-Pesa body to /api/v1/customers and refetches on 422 value_already_exist', async () => {
    const { calls, fetchImpl } = fakeFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/customers') {
        return jsonResponse(422, { error: { code: 'value_already_exist', message: 'external_id already exists' } });
      }
      if (call.method === 'GET' && call.url === 'https://gateway.example.test/api/v1/customers/confetti-254712345678') {
        return jsonResponse(200, { customer: { lago_id: 'cus-123', external_id: 'confetti-254712345678' } });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } });
    });
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test/api/', apiKey: API_KEY, fetchImpl });
    const customer = await client.ensureCustomer('0712345678');
    assert.equal(customer.lago_id, 'cus-123');
    assert.equal(customer.external_id, 'confetti-254712345678');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://gateway.example.test/api/v1/customers');
    assert.deepEqual(calls[0].body, {
      customer: {
        external_id: 'confetti-254712345678',
        name: 'M-Pesa 254712345678',
        phone: '254712345678',
        currency: 'KES',
        billing_configuration: {
          payment_provider: 'mpesa',
          payment_provider_code: 'mpesa',
          provider_customer_id: '254712345678',
          sync_with_provider: true,
        },
      },
    });
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].url, 'https://gateway.example.test/api/v1/customers/confetti-254712345678');
    assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
    assert.ok(calls[0].hasSignal, 'requests carry an abort signal');
    assert.ok(!JSON.stringify(customer).includes(API_KEY));
  });

  it('ensureCustomer refetches on 422 when details/message contain value_already_exist', async () => {
    const variants: Array<[string, unknown]> = [
      ['error_details', { error_details: { external_id: ['value_already_exist'] } }],
      ['details', { details: { external_id: ['value_already_exist'] } }],
      ['message', { error: 'value_already_exist: external_id taken' }],
    ];
    for (const [name, errorBody] of variants) {
      const { calls, fetchImpl } = fakeFetch((call) => {
        if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/customers') return jsonResponse(422, errorBody);
        if (call.method === 'GET' && call.url === 'https://gateway.example.test/api/v1/customers/confetti-254712345678') {
          return jsonResponse(200, { customer: { lago_id: 'cus-existing', external_id: 'confetti-254712345678' } });
        }
        return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } });
      });
      const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test', apiKey: API_KEY, fetchImpl });
      const customer = await client.ensureCustomer('0712345678');
      assert.equal(customer.lago_id, 'cus-existing', name);
      assert.equal(calls.length, 2, name);
      assert.equal(calls[1].url, 'https://gateway.example.test/api/v1/customers/confetti-254712345678', name);
    }
  });

  it('ensureCardCustomer posts the legacy Paystack body with a 16-char hashed-email external_id', async () => {
    const { calls, fetchImpl } = fakeFetch(() => jsonResponse(201, { customer: { lago_id: 'cus-card-1' } }));
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test', apiKey: API_KEY, fetchImpl });
    const customer = await client.ensureCardCustomer('Person@Example.Test');
    const expectedExternalId = `confetti-card-${createHash('sha256').update('person@example.test').digest('hex').slice(0, 16)}`;
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://gateway.example.test/api/v1/customers');
    assert.deepEqual(calls[0].body, {
      customer: {
        external_id: expectedExternalId,
        name: 'Card person@example.test',
        email: 'person@example.test',
        currency: 'KES',
        billing_configuration: {
          payment_provider: 'paystack',
          payment_provider_code: 'paystack',
          provider_customer_id: expectedExternalId,
          sync_with_provider: true,
        },
      },
    });
    assert.equal(customer.external_id, expectedExternalId);
    assert.equal(customer.lago_id, 'cus-card-1');
    await assert.rejects(
      () => client.ensureCardCustomer('nope'),
      (error: unknown) => error instanceof LagoGatewayError && (error as LagoGatewayError).code === 'invalid-email',
    );
  });

  it('ensureCardCustomer refetches by external_id on 422 value_already_exist', async () => {
    const expectedExternalId = `confetti-card-${createHash('sha256').update('person@example.test').digest('hex').slice(0, 16)}`;
    const { calls, fetchImpl } = fakeFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/customers') {
        return jsonResponse(422, { error_details: { external_id: ['value_already_exist'] } });
      }
      if (call.method === 'GET') return jsonResponse(200, { customer: { lago_id: 'cus-card-existing', external_id: expectedExternalId } });
      return jsonResponse(404, {});
    });
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test', apiKey: API_KEY, fetchImpl });
    const customer = await client.ensureCardCustomer('Person@Example.Test');
    assert.equal(customer.lago_id, 'cus-card-existing');
    assert.equal(customer.external_id, expectedExternalId);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].url, `https://gateway.example.test/api/v1/customers/${expectedExternalId}`);
  });

  it('ensureAddOn POSTs /api/v1/add_ons and treats any 422 as already-exists (no GET)', async () => {
    const { calls, fetchImpl } = fakeFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/add_ons') {
        return jsonResponse(422, { error: { code: 'value_already_exist', message: 'code already exists' } });
      }
      return jsonResponse(500, { error: 'unexpected call' });
    });
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test/api/', apiKey: API_KEY, fetchImpl });
    const addOn = await client.ensureAddOn();
    assert.deepEqual(addOn, { code: 'confetti-payment' });
    assert.equal(calls.length, 1, 'no follow-up GET after 422');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://gateway.example.test/api/v1/add_ons');
    assert.deepEqual(calls[0].body, {
      add_on: { name: 'Confetti Payment', code: 'confetti-payment', amount_cents: 100, amount_currency: 'KES' },
    });
  });

  it('ensureAddOn, createInvoice, requestPayment, getInvoice and listInvoices hit exact /api/v1 URLs', async () => {
    const { calls, fetchImpl } = fakeFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/add_ons') {
        return jsonResponse(201, { add_on: { code: 'confetti-payment', lago_id: 'addon-1' } });
      }
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/invoices') {
        return jsonResponse(201, { invoice: { lago_id: 'inv-9', number: 'INV-9', status: 'finalized', total_amount_cents: 25000 } });
      }
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/invoices/inv-9/payment_url') {
        return jsonResponse(200, { invoice_payment_details: { payment_url: 'https://pay.example.test/checkout/9' } });
      }
      if (call.method === 'POST' && call.url === 'https://gateway.example.test/api/v1/invoices/inv-10/payment_url') {
        return jsonResponse(200, { invoice_payment_details: { paymentUrl: 'https://pay.example.test/checkout/10' } });
      }
      if (call.method === 'GET' && call.url === 'https://gateway.example.test/api/v1/invoices/inv-9') {
        return jsonResponse(200, { invoice: { lago_id: 'inv-9', number: 'INV-9', status: 'paid', total_amount_cents: 25000 } });
      }
      if (call.method === 'GET' && call.url === 'https://gateway.example.test/api/v1/invoices?per_page=100') {
        return jsonResponse(200, { invoices: [{ lago_id: 'inv-9' }, { lago_id: 'inv-10' }] });
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } });
    });
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test/api', apiKey: API_KEY, fetchImpl });

    const addOn = await client.ensureAddOn();
    assert.equal(addOn.code, 'confetti-payment');
    assert.equal(addOn.lago_id, 'addon-1');
    assert.deepEqual(calls[0].body, {
      add_on: { name: 'Confetti Payment', code: 'confetti-payment', amount_cents: 100, amount_currency: 'KES' },
    });

    const invoice = await client.createInvoice('confetti-254712345678', 25000);
    assert.equal(invoice.lago_id, 'inv-9');
    const createCall = calls.find((c) => c.method === 'POST' && c.url === 'https://gateway.example.test/api/v1/invoices')!;
    assert.deepEqual(createCall.body, {
      invoice: {
        external_customer_id: 'confetti-254712345678',
        currency: 'KES',
        fees: [{ add_on_code: 'confetti-payment', quantity: 1, unit_amount_cents: 25000 }],
      },
    });

    const payment = await client.requestPayment('inv-9');
    assert.equal(payment.payment_url, 'https://pay.example.test/checkout/9');
    const paymentCall = calls.find((c) => c.url.endsWith('/invoices/inv-9/payment_url'))!;
    assert.equal(paymentCall.method, 'POST');
    assert.equal(paymentCall.url, 'https://gateway.example.test/api/v1/invoices/inv-9/payment_url');
    assert.equal(paymentCall.rawBody, '{}');
    assert.equal(paymentCall.headers['Content-Type'], 'application/json');

    const payment2 = await client.requestPayment('inv-10');
    assert.equal(payment2.paymentUrl, 'https://pay.example.test/checkout/10');

    assert.equal((await client.getInvoice('inv-9')).status, 'paid');
    const getCall = calls.find((c) => c.method === 'GET' && c.url === 'https://gateway.example.test/api/v1/invoices/inv-9')!;
    assert.ok(getCall, 'getInvoice GETs /api/v1/invoices/{id}');

    assert.deepEqual((await client.listInvoices()).map((i) => i.lago_id), ['inv-9', 'inv-10']);
    const listCall = calls.find((c) => c.url.includes('per_page=100'))!;
    assert.equal(listCall.method, 'GET');
    assert.equal(listCall.url, 'https://gateway.example.test/api/v1/invoices?per_page=100');
    assert.ok(calls.every((c) => c.url.startsWith('https://gateway.example.test/api/v1/')), 'every request carries /api/v1');
  });

  it('payerLabelFromInvoice never exposes a raw M-Pesa phone embedded in the customer name', () => {
    assert.equal(
      payerLabelFromInvoice({ customer: { name: 'M-Pesa 254712345678', phone: '254712345678' } }),
      '+254 7••• •••678',
    );
    assert.equal(
      payerLabelFromInvoice({ customer: { name: 'M-Pesa +254 712 345 678', email: 'Person@Example.Test', phone: '254712345678' } }),
      'p•••@example.test',
    );
    assert.equal(payerLabelFromInvoice({ customer: { name: 'M-Pesa 254712345678' } }), null);
    assert.equal(payerLabelFromInvoice({ customer: { name: 'Alice Payer', phone: '254712345678' } }), 'Alice Payer');
    assert.equal(payerLabelFromInvoice({ customer: { name: 'M-Pesa Shop', phone: '254712345678' } }), 'M-Pesa Shop');
  });

  it('maps gateway failures to typed errors without the API key', async () => {
    const { fetchImpl } = fakeFetch(() => jsonResponse(502, { error: { code: 'upstream_down', message: 'gateway exploded' } }));
    const client = new LagoGatewayClient({ baseUrl: 'https://gateway.example.test', apiKey: API_KEY, fetchImpl });
    await assert.rejects(() => client.getInvoice('inv-1'), (error: unknown) => {
      assert.ok(error instanceof LagoGatewayError);
      const failure = error as LagoGatewayError;
      assert.equal(failure.status, 502);
      assert.equal(failure.code, 'upstream_down');
      assert.equal(failure.errorMessage, 'gateway exploded');
      assert.ok(!failure.message.includes(API_KEY));
      assert.ok(!JSON.stringify({ s: failure.status, c: failure.code, m: failure.errorMessage }).includes(API_KEY));
      return true;
    });
  });
});
