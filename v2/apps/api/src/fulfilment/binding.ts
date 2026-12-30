import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { audit, revoke } from './resolver';
import type { AdminScope, Fulfilment } from './index';

function id(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
    || value === '00000000-0000-0000-0000-000000000000') throw new BadRequestException();
  return value;
}
export function parseBinding(scope: AdminScope, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException();
  const b = body as Record<string,unknown>;
  const wallet = scope.merchant === 'spidmax-wallet';
  const keys = ['accountId','currency','amountMinor','kind',...(wallet ? ['postedCreditId'] : ['orderId','productId'])];
  if (Object.keys(b).length !== keys.length || !keys.every(k => Object.hasOwn(b,k)) || b.currency !== 'KES'
    || typeof b.amountMinor !== 'number' || !Number.isSafeInteger(b.amountMinor) || b.amountMinor < 100 || b.amountMinor > 100000000
    || b.kind !== (wallet ? 'lago-credit-posted' : scope.merchant === 'spidmax-wifi' ? 'wifi' : 'subscription')) throw new BadRequestException();
  return { account:id(b.accountId), match:id(wallet ? b.postedCreditId : b.orderId), product:wallet ? null : id(b.productId), amount:b.amountMinor };
}

// A tenant-specific trusted order/ledger server attests its own existing record.
// Never accept a payment state, merchant, action, amount to credit, or destination override.
export async function bind(tx: PoolClient, service: Fulfilment, scope: AdminScope, reference: string,
  input: ReturnType<typeof parseBinding> | null) {
  const finish = async (payment: string | null, outcome: string) => {
    await audit(tx,scope.actorId,scope.merchant,payment,input ? 'bind' : 'revoke',outcome);
    return outcome;
  };
  const { rows:[p] } = await tx.query(`SELECT p.id,e.amount_minor,e.revoked_at FROM confetti_v2.payments p
    JOIN confetti_v2.fulfilment_evidence e ON e.payment_id=p.id AND e.reference=p.provider_reference
    JOIN confetti_v2.ops_binding b ON b.payment_id=p.id AND b.business=e.merchant AND b.source='metadata'
    WHERE p.provider_reference=$1 AND e.merchant=$2 AND p.status='succeeded' AND NOT p.is_simulated
      AND p.currency='KES' AND p.amount_minor=e.amount_minor FOR UPDATE OF p,e,b`,[reference,scope.merchant]);
  if (!p) return finish(null,'missing');
  if (!input) { await revoke(tx,p.id); return finish(p.id,'revoked'); }
  if (p.revoked_at) return finish(p.id,'conflict');
  if (Number(p.amount_minor) !== input.amount) {
    await revoke(tx,p.id); return finish(p.id,'conflict');
  }
  const values = [p.id,scope.merchant,input.account,input.match,input.product];
  await tx.query(`INSERT INTO confetti_v2.fulfilment_match(payment_id,merchant,account_id,match_id,product_id)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,values);
  const same = await tx.query(`SELECT 1 FROM confetti_v2.fulfilment_match WHERE payment_id=$1 AND merchant=$2
    AND account_id=$3 AND match_id=$4 AND product_id IS NOT DISTINCT FROM $5`,values);
  if (!same.rowCount) { await revoke(tx,p.id); return finish(p.id,'conflict'); }
  const outcome = await service.enqueue(tx,p.id);
  if (outcome !== 'queued' && outcome !== 'duplicate') {
    await revoke(tx,p.id); return finish(p.id,'conflict');
  }
  return finish(p.id,outcome);
}
