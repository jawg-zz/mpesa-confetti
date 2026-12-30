import { businesses } from '../operations/store';
import { checkSettlement, successful } from './settlement';

type Fields = Record<string, unknown>;
interface Canonical {
  provider_reference: string; provider_transaction: string | null;
  amount_minor: string; method: 'mpesa' | 'card';
}
const record = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const invalid = 'invalid-routing-evidence'; // never a business code; forces owner review

// A Lago signature authenticates the envelope, not a payer's BillRefNumber.
// Keep each product/prefix/receipt set together; never join unrelated metadata.
function collect(entries: [string, unknown][], codes: string[], hints: Set<string>, providerId: string | null) {
  const fields = new Map<string, unknown>();
  for (const [key, value] of entries) {
    if (key === 'merchant_code' || key === 'business_code') {
      codes.push(typeof value === 'string' && businesses.has(value) ? value : invalid);
    } else if (/^(business|merchant|tenant)/i.test(key)) {
      codes.push(invalid);
    } else if (['mpesa_product','mpesa_prefix','mpesa_trans_id','mpesa_receipt_number','mpesa_source'].includes(key)) {
      if (fields.has(key) && fields.get(key) !== value) codes.push(invalid);
      fields.set(key,value);
    }
  }
  const product = fields.get('mpesa_product'), prefix = fields.get('mpesa_prefix');
  // Incomplete hints may contradict a trusted assignment but cannot create one.
  // Collect across containers for disagreement only, never for corroboration.
  if (prefix != null) hints.add(typeof prefix === 'string' && businesses.has(prefix) ? prefix : invalid);
  if (product != null) hints.add([...businesses].find(([,slug]) => slug === product)?.[0] ?? invalid);
  if (prefix == null || product == null) return;
  if (typeof prefix !== 'string' || !businesses.has(prefix) || businesses.get(prefix) !== product) {
    codes.push(invalid);
    return;
  }
  const ids = ['mpesa_trans_id','mpesa_receipt_number'].filter(key => fields.has(key));
  if (!providerId || !ids.length) return;
  if (ids.some(key => fields.get(key) !== providerId) || (fields.has('mpesa_source') && fields.get('mpesa_source') !== 'c2b')) {
    codes.push(invalid);
    return;
  }
  codes.push(prefix);
}

/** Only for a claimed Lago inbox row after digest, type and canonical payment checks.
 * Routing says who can see a payment; it never proves entitlement or wallet posting.
 */
export function routingCodes(event: unknown, p: Canonical, previousBusiness?: string): string[] {
  if (!record(event) || (event.webhook_type !== 'invoice.payment_status_updated' && event.webhook_type !== 'payment.succeeded')) return [];
  const payment = event.payment;
  if (payment != null && !record(payment)) return [];
  const invoice = event.invoice ?? payment?.payable;
  if (!record(invoice) || invoice.lago_id !== p.provider_reference || invoice.status !== 'finalized'
    || invoice.payment_status !== 'succeeded' || invoice.currency !== 'KES' || invoice.total_amount_cents !== Number(p.amount_minor)
    || invoice.total_paid_amount_cents !== invoice.total_amount_cents || (event.webhook_type === 'payment.succeeded' && !payment)
    || (invoice.id != null && invoice.id !== p.provider_reference) || (invoice.lagoId != null && invoice.lagoId !== p.provider_reference)
    || (event.invoice && payment?.payable != null) || event.payments != null || invoice.payment != null
    || (invoice.payments != null && (!Array.isArray(invoice.payments) || invoice.payments.length))) return [];
  const sources = [event,invoice,...(payment ? [payment] : [])];
  if (sources.some(s => [s.test_mode,s.is_simulated,s.sandbox,s.simulated].some(v => v != null && v !== false))) return [];
  const checked = checkSettlement(invoice,null,p.provider_reference,Number(p.amount_minor),payment ?? undefined,p.method);
  if ('reason' in checked || checked.method !== p.method || (checked.transaction && checked.transaction !== p.provider_transaction)) return [];
  if (payment && (!checked.transaction || payment.amount_cents !== invoice.total_amount_cents || payment.amount_currency !== 'KES'
    || payment.payment_status !== 'succeeded' || (payment.payable == null && payment.lago_payable_id !== p.provider_reference))) return [];
  return collectCodes(sources,p,payment,previousBusiness);
}

/** A claimed and digest-checked duplicate can contradict a confirmed invoice
 * without supplying the method or full invoice required to grant access. */
export function conflictEvidence(event: unknown, p: Canonical) {
  if (!record(event) || typeof event.webhook_type !== 'string'
    || !['invoice.payment_status_updated','invoice.payment_succeeded','payment.succeeded'].includes(event.webhook_type)) return null;
  const payment = event.payment;
  if (payment != null && !record(payment)) return null;
  const invoice = event.invoice ?? payment?.payable;
  if (invoice != null && !record(invoice)) return null;
  const ref = p.provider_reference;
  const sources = [event,...(invoice ? [invoice] : []),...(payment ? [payment] : [])];
  const ids = payment?.invoice_ids;
  if ((invoice?.lago_id ?? payment?.lago_payable_id) !== ref || (event.invoice && payment?.payable)
    || (invoice && invoice.lago_id !== ref) || (invoice?.id != null && invoice.id !== ref)
    || (invoice?.lagoId != null && invoice.lagoId !== ref)
    || (payment?.lago_payable_id != null && payment.lago_payable_id !== ref)
    || (payment?.payable_type != null && payment.payable_type !== 'Invoice')
    || (ids != null && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== ref))
    || sources.some(s => [s.test_mode,s.is_simulated,s.sandbox,s.simulated].some(v => v != null && v !== false))
    || !successful(payment?.payment_status ?? invoice?.payment_status)) return null;
  // Expose only a contradiction predicate, never grantable codes.
  return { invoice: invoice ?? undefined, payment: payment ?? undefined,
    contradicts: (business?: string) => !!business && collectCodes(sources,p,payment,business)
      .some(code => businesses.get(code) !== business) };
}

function collectCodes(sources: Fields[], p: Canonical, payment?: Fields | null, previousBusiness?: string) {
  const providerId = p.method === 'mpesa' && typeof payment?.provider_payment_id === 'string' && payment.provider_payment_id.trim()
    ? payment.provider_payment_id : null;
  const codes: string[] = [];
  const hints = new Set<string>();
  for (const source of sources) {
    collect(Object.entries(source),codes,hints,providerId);
    for (const key of ['metadata','metadatas']) {
      const meta = source[key];
      if (meta == null) continue;
      if (record(meta)) collect(Object.entries(meta),codes,hints,providerId);
      else if (Array.isArray(meta)) {
        const entries: [string,unknown][] = [];
        for (const entry of meta) {
          if (!record(entry) || typeof entry.key !== 'string') codes.push(invalid);
          else entries.push([entry.key,entry.value]);
        }
        collect(entries,codes,hints,providerId);
      } else codes.push(invalid);
    }
  }
  if (hints.size && (hints.size > 1 || codes.some(code => !hints.has(code))
      || (previousBusiness && [...hints].some(code => businesses.get(code) !== previousBusiness)))) {
    codes.push(invalid);
  }
  return codes;
}
