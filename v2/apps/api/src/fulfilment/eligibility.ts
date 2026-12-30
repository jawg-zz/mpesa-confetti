import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';

export const actions = {
  'spidmax-wifi': 'wifi.activate',
  'spidmax-cyber': 'subscription.entitle',
  'spidmax-wallet': 'wallet.credited_notice',
} as const;
export type Merchant = keyof typeof actions;
export const opaque = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v);
export const merchant = (v: unknown): v is Merchant => typeof v === 'string' && Object.hasOwn(actions, v);
export interface Canonical { paymentId: string; reference: string; amountMinor: number }
export interface Resolution {
  tenant: { status: 'matched'; trusted: true; merchant: Merchant; reference: string };
  settlement: { verified: true; reference: string; currency: 'KES'; paidMinor: number; totalMinor: number };
  match: {
    status: 'matched'; trusted: true; merchant: Merchant; reference: string;
    accountId: string; amountMinor: number; currency: 'KES';
  } & ({ kind: 'wifi' | 'subscription'; orderId: string; productId: string }
    | { kind: 'lago-topup'; credited: true; creditId: string });
}
// Trusted integration port, NOT an HTTP request schema. Return null on any ambiguity.
export type Resolve = (tx: PoolClient, payment: Readonly<Canonical>) => Promise<Resolution | null>;

export function qualify(p: Canonical, r: Resolution | null) {
  const t = r?.tenant, m = r?.match, s = r?.settlement;
  if (t?.status !== 'matched' || t.trusted !== true || !merchant(t.merchant) || t.reference !== p.reference
    || m?.status !== 'matched' || m.trusted !== true || m.merchant !== t.merchant
    || !opaque(m.accountId) || !p.reference?.trim() || m.reference !== p.reference
    || s?.verified !== true || s.reference !== p.reference || s.currency !== 'KES' || m.currency !== 'KES'
    || !Number.isSafeInteger(p.amountMinor) || p.amountMinor < 100 || p.amountMinor > 100000000
    || s.totalMinor !== p.amountMinor || s.paidMinor !== p.amountMinor || m.amountMinor !== p.amountMinor) return null;
  const base = { merchant: t.merchant, action: actions[t.merchant], accountId: m.accountId };
  if (t.merchant === 'spidmax-wallet' && m.kind === 'lago-topup' && m.credited === true && opaque(m.creditId))
    return { ...base, matchId: m.creditId, productId: null };
  if (((t.merchant === 'spidmax-wifi' && m.kind === 'wifi') || (t.merchant === 'spidmax-cyber' && m.kind === 'subscription'))
    && opaque(m.orderId) && opaque(m.productId)) return { ...base, matchId: m.orderId, productId: m.productId };
  return null;
}

export async function enqueue(tx: PoolClient, paymentId: string, resolve: Resolve, enabled: readonly Merchant[]) {
  if (!enabled.length) return 'disabled';
  const { rows: [row] } = await tx.query(`SELECT id,provider_reference,amount_minor FROM confetti_v2.payments
    WHERE id=$1 AND status='succeeded' AND NOT is_simulated AND currency='KES'
      AND first_confirmed_at IS NOT NULL AND confirmation_source IN ('webhook','poll','reconciliation')
      AND btrim(provider_reference) <> '' FOR UPDATE`, [paymentId]);
  if (!row) return 'blocked';
  const p = Object.freeze({ paymentId: row.id, reference: row.provider_reference, amountMinor: Number(row.amount_minor) });
  const job = qualify(p, await resolve(tx, p));
  if (!job) return 'blocked';
  if (!enabled.includes(job.merchant)) return 'disabled';
  const values = [p.paymentId, job.merchant, job.action, job.accountId, job.matchId, job.productId];
  const inserted = await tx.query(`INSERT INTO confetti_v2.fulfilment_outbox
    (payment_id,merchant,action,account_id,match_id,product_id,id) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (payment_id) DO NOTHING`, [...values, randomUUID()]);
  if (inserted.rowCount) return 'queued';
  const same = await tx.query(`SELECT 1 FROM confetti_v2.fulfilment_outbox WHERE payment_id=$1 AND merchant=$2
    AND action=$3 AND account_id=$4 AND match_id=$5 AND product_id IS NOT DISTINCT FROM $6`, values);
  return same.rowCount ? 'duplicate' : 'conflict';
}
