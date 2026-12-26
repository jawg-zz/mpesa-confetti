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
  providerReference: string;
  method: PaymentMethod;
  amountMinor: number;
  status: 'succeeded' | 'failed';
  payerLabel?: string | null;
}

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
