'use strict';
// C2B-after-failed-STK regression: the same Lago invoice can first fail an STK
// prompt and later be settled by a manual paybill payment. The invoice id is
// the payment key, so the success must upgrade the failed row rather than being
// swallowed as a duplicate.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const server = require('../server.js');
const { app, addPayment } = server;

let srv;
let base;
before(async () => {
  srv = app.listen(0);
  await new Promise((resolve) => srv.once('listening', resolve));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => {
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  await new Promise((resolve) => srv.close(resolve));
});

async function feed(id) {
  const res = await fetch(base + '/api/payments?limit=100');
  const arr = await res.json();
  return arr.filter((p) => p.transactionId === id);
}

describe('failed STK → C2B success on the same invoice', () => {
  it('upgrades the failed row to success instead of dropping it', async () => {
    const id = 'inv-upgrade-' + Date.now();
    addPayment({ payer: 'M-Pesa 0712***678', amount: 1, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: false, errorMessage: 'payment failed' });
    addPayment({ payer: 'M-Pesa 0712***678', amount: 1, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: true });
    const rows = await feed(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].success, true);
    assert.equal(rows[0].amount, 1);
  });

  it('never downgrades a successful payment to failed', async () => {
    const id = 'inv-nodowngrade-' + Date.now();
    addPayment({ payer: 'M-Pesa 0712***678', amount: 5, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: true });
    addPayment({ payer: 'M-Pesa 0712***678', amount: 5, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: false });
    const rows = await feed(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].success, true);
  });

  it('keeps the upgraded payment newest in the feed', async () => {
    const id = 'inv-order-' + Date.now();
    addPayment({ payer: 'M-Pesa 0712***678', amount: 2, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: false });
    addPayment({ payer: 'Other', amount: 9, phone: '', time: new Date().toISOString(), transactionId: id + '-other', success: true });
    addPayment({ payer: 'M-Pesa 0712***678', amount: 2, phone: '0712***678', time: new Date().toISOString(), transactionId: id, success: true });
    const res = await fetch(base + '/api/payments?limit=100');
    const arr = await res.json();
    const iUpgraded = arr.findIndex((p) => p.transactionId === id);
    const iOther = arr.findIndex((p) => p.transactionId === id + '-other');
    assert.ok(iUpgraded >= 0 && iOther >= 0);
    assert.ok(iUpgraded < iOther, 'upgraded payment should sort ahead of the older other payment');
  });
});
