import type { PaymentMethod, PaymentSummary, PaymentStatus, CreatePaymentRequest } from '@confetti/contracts';

export interface InsertPromotedPaymentInput {
  id: string;
  method: PaymentMethod;
  amountMinor: number;
  currency: 'KES';
  payerLabel: string | null;
  providerReference: string;
}

export interface CreateLivePendingInput {
  providerReference: string;
  method: PaymentMethod;
  amountMinor: number;
  payerLabel?: string | null;
}

export interface UpsertLivePaymentInput {
  /** Claimed verified webhook only; never a request field or transaction ID. */
  inboxId?: number | string;
  source?: 'webhook' | 'poll' | 'reconciliation';
  settledAt?: string;
  transaction?: string;
  providerReference: string;
  method: PaymentMethod;
  amountMinor: number;
  status: 'succeeded' | 'failed';
  payerLabel?: string | null;
  /** Provider-side (e.g. Lago invoice) creation time as an ISO datetime. */
  createdAt?: string;
}

const LIVE_PAYMENT_CREATED_AT_MIN_MS = Date.UTC(2000, 0, 1);

/**
 * Validate a provider-supplied createdAt: must be a parseable date
 * string, not in the future, and not absurdly old. Returns the
 * normalized ISO string, or undefined when absent/invalid (callers
 * then keep the existing/default timestamp behavior).
 */
export function normalizeLivePaymentCreatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return undefined;
  if (ms < LIVE_PAYMENT_CREATED_AT_MIN_MS || ms > Date.now()) return undefined;
  return new Date(ms).toISOString();
}

export const validLivePaymentCreatedAt = normalizeLivePaymentCreatedAt;

export interface UpsertLivePaymentResult {
  payment: PaymentSummary;
  created: boolean;
  changed: boolean;
}

export interface PaymentRepository {
  list(): Promise<PaymentSummary[]>;
  get(id: string): Promise<PaymentSummary | null>;
  create(request: CreatePaymentRequest): Promise<PaymentSummary>;
  transition(id: string, status: Exclude<PaymentStatus, 'pending'>): Promise<PaymentSummary | null>;
  findByProviderReference(reference: string): Promise<PaymentSummary | null>;
  insertPromoted(input: InsertPromotedPaymentInput): Promise<PaymentSummary>;
  createLivePending(input: CreateLivePendingInput): Promise<PaymentSummary>;
  /** True only when the signed conflict and its inbox outcome committed together. */
  quarantineWebhookConflict?(inboxId: number | string): Promise<boolean>;
  upsertLivePayment(input: UpsertLivePaymentInput): Promise<UpsertLivePaymentResult>;
}

export function paymentFromRow(row: Record<string, unknown>): PaymentSummary {
  return {
    id: String(row.id), status: row.status as PaymentStatus, method: row.method as PaymentSummary['method'],
    amountMinor: Number(row.amount_minor), currency: 'KES', payerLabel: row.payer_label == null ? null : String(row.payer_label),
    isSimulated: row.is_simulated === undefined ? true : Boolean(row.is_simulated),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export class SettlementConflict extends Error {
  constructor() { super('settlement-conflict'); }
}

export function assertCompatible(existing: PaymentSummary, input: UpsertLivePaymentInput) {
  if (existing.isSimulated || existing.amountMinor !== input.amountMinor || existing.method !== input.method || existing.currency !== 'KES') {
    throw new SettlementConflict();
  }
}
