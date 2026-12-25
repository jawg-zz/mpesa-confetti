export type PaymentStatus = 'pending' | 'succeeded' | 'failed';
export type PaymentMethod = 'mpesa' | 'card';
export interface PaymentSummary {
  id: string;
  status: PaymentStatus;
  method: PaymentMethod;
  amountMinor: number;
  currency: 'KES';
  payerLabel: string | null;
  isSimulated: boolean;
  createdAt: string;
}
export interface CreatePaymentRequest { method: PaymentMethod; amountMinor: number; phone?: string; email?: string; }
export interface ApiError { error: string; message: string; }
/**
 * Legacy-compatible terminal outcome rule: pending may resolve either way,
 * failed may later be corrected to succeeded, and succeeded never regresses.
 */
export function canTransitionPaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  if (from === 'succeeded') return to === 'succeeded';
  if (from === 'failed') return to === 'failed' || to === 'succeeded';
  return true;
}
export function validateCreatePayment(input: unknown): input is CreatePaymentRequest {
  if (!input || typeof input !== 'object') return false;
  const value = input as Record<string, unknown>;
  if (!['mpesa', 'card'].includes(String(value.method))) return false;
  if (!Number.isSafeInteger(value.amountMinor) || Number(value.amountMinor) < 100 || Number(value.amountMinor) > 100_000_000) return false;
  return value.method === 'mpesa'
    ? typeof value.phone === 'string' && /^\+?254(?:7|1)\d{8}$/.test(value.phone.replace(/[\s-]/g, ''))
    : typeof value.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email);
}
