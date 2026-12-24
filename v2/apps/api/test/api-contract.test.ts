import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateCreatePayment } from '@confetti/contracts';
describe('API boundary contract', () => {
  it('rejects malformed / legacy major-unit charge bodies', () => {
    assert.equal(validateCreatePayment({ phone: '0712345678', amount: 100 }), false);
    assert.equal(validateCreatePayment({ method: 'mpesa', amountMinor: 500, phone: 'not-a-phone' }), false);
  });
  it('keeps valid input bounded to an integer minor-unit amount', () => {
    assert.equal(validateCreatePayment({ method: 'mpesa', amountMinor: 12500, phone: '254712345678' }), true);
    assert.equal(validateCreatePayment({ method: 'card', amountMinor: 12500.3, email: 'a@b.test' }), false);
  });
});
