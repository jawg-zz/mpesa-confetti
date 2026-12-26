/**
 * Shadow payments: a separate, admin-only projection of verified Lago
 * inbox events. A shadow row itself is not a live payment: it never
 * appears in the SSE payment feed. Promotion (flag-gated, admin-only)
 * is the only path that copies a validated shadow row into the live
 * payments table; see ShadowPromotionService.
 */

export interface ShadowPaymentCandidate {
  id?: string;
  provider: string;
  providerReference: string;
  status: 'succeeded';
  method: string | null;
  amountMinor: number;
  currency: 'KES';
  payerLabel: string | null;
  organizationId: string | null;
  eventType: string | null;
  sourceWebhookId: number | string | null;
}

export type NewShadowPayment = ShadowPaymentCandidate;
export type ShadowPaymentInsertInput = ShadowPaymentCandidate;
export type CreateShadowPaymentInput = ShadowPaymentCandidate;

/** Allowlisted safe fields only: no raw webhook payload, no contact data. */
export interface ShadowPaymentSummary {
  id: string;
  provider: string;
  providerReference: string;
  status: string;
  method: string | null;
  amountMinor: number;
  currency: string;
  payerLabel: string | null;
  organizationId: string | null;
  eventType: string | null;
  sourceWebhookId: number | string | null;
  createdAt: string;
  promotedAt: string | null;
  promotedPaymentId: string | null;
  methodCorrectedAt: string | null;
  methodCorrectedFrom: string | null;
  methodCorrectionNote: string | null;
}

export type ShadowPaymentRow = ShadowPaymentSummary;
export type ShadowPayment = ShadowPaymentSummary;

export interface ShadowPaymentInsertResult {
  id: string | null;
  duplicate: boolean;
  inserted: boolean;
}

export interface ShadowPaymentStats {
  total: number;
}

export interface ShadowPaymentRepository {
  insert(candidate: ShadowPaymentCandidate): Promise<ShadowPaymentInsertResult>;
  stats(): Promise<ShadowPaymentStats>;
  list(limit?: number): Promise<ShadowPaymentSummary[]>;
  get(id: string): Promise<ShadowPaymentSummary | null>;
  markPromoted(id: string, paymentId: string, expectedMethod: string): Promise<ShadowPaymentSummary | null>;
  correctMethod(id: string, method: string, note?: string | null): Promise<ShadowPaymentSummary | null>;
}

export type ShadowPaymentsRepository = ShadowPaymentRepository;
export type ShadowPaymentsRepositoryInterface = ShadowPaymentRepository;
export type ShadowPaymentStore = ShadowPaymentRepository;

/** Maps a raw shadow_payments row to the allowlisted summary shape. */
export function shadowPaymentFromRow(row: Record<string, unknown>): ShadowPaymentSummary {
  return {
    id: String(row.id),
    provider: String(row.provider ?? 'lago'),
    providerReference: String(row.provider_reference ?? row.providerReference ?? ''),
    status: String(row.status ?? 'succeeded'),
    method: row.method == null ? null : String(row.method),
    amountMinor: Number(row.amount_minor ?? row.amountMinor ?? 0),
    currency: String(row.currency ?? 'KES'),
    payerLabel: (row.payer_label ?? row.payerLabel) == null ? null : String(row.payer_label ?? row.payerLabel),
    organizationId: (row.organization_id ?? row.organizationId) == null ? null : String(row.organization_id ?? row.organizationId),
    eventType: (row.event_type ?? row.eventType) == null ? null : String(row.event_type ?? row.eventType),
    sourceWebhookId: normalizeSourceWebhookId(row.source_webhook_id ?? row.sourceWebhookId ?? null),
    createdAt: toIsoString(row.created_at ?? row.createdAt),
    promotedAt: (row.promoted_at ?? row.promotedAt) == null ? null : toIsoString(row.promoted_at ?? row.promotedAt),
    promotedPaymentId: (row.promoted_payment_id ?? row.promotedPaymentId) == null ? null : String(row.promoted_payment_id ?? row.promotedPaymentId),
    methodCorrectedAt: (row.method_corrected_at ?? row.methodCorrectedAt) == null ? null : toIsoString(row.method_corrected_at ?? row.methodCorrectedAt),
    methodCorrectedFrom: (row.method_corrected_from ?? row.methodCorrectedFrom) == null ? null : String(row.method_corrected_from ?? row.methodCorrectedFrom),
    methodCorrectionNote: (row.method_correction_note ?? row.methodCorrectionNote) == null ? null : String(row.method_correction_note ?? row.methodCorrectionNote),
  };
}

function normalizeSourceWebhookId(value: unknown): number | string | null {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const text = String(value);
  if (text.trim() !== '' && Number.isSafeInteger(Number(text))) return Number(text);
  return text;
}

function toIsoString(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/** Sanitizes an optional list limit: undefined/non-finite -> fallback, never negative. */
export function sanitizeShadowListLimit(limit: number | undefined, fallback = 20): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(0, Math.floor(limit));
}
