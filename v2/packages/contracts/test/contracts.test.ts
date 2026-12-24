import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canTransitionPaymentStatus, validateCreatePayment } from '../src/index.js';
describe('create-payment contract', () => {
  it('accepts valid M-Pesa and card requests', () => {
    assert.equal(validateCreatePayment({method:'mpesa', amountMinor:100, phone:'+254712345678'}), true);
    assert.equal(validateCreatePayment({method:'card', amountMinor:100, email:'a@example.test'}), true);
  });
  it('rejects unsafe amount and incomplete contact data', () => {
    assert.equal(validateCreatePayment({method:'mpesa', amountMinor:99, phone:'0712345678'}), false);
    assert.equal(validateCreatePayment({method:'card', amountMinor:100, email:'bad'}), false);
  });
});

describe('payment outcome transitions', () => {
  it('allows pending outcomes and a failed-to-succeeded correction', () => {
    assert.equal(canTransitionPaymentStatus('pending', 'failed'), true);
    assert.equal(canTransitionPaymentStatus('pending', 'succeeded'), true);
    assert.equal(canTransitionPaymentStatus('failed', 'succeeded'), true);
  });
  it('does not allow a succeeded payment to regress', () => {
    assert.equal(canTransitionPaymentStatus('succeeded', 'failed'), false);
    assert.equal(canTransitionPaymentStatus('succeeded', 'pending'), false);
    assert.equal(canTransitionPaymentStatus('succeeded', 'succeeded'), true);
  });
});
