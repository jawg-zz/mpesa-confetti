import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type Role = 'owner' | 'manager' | 'cashier' | 'screen';
export interface Actor { id: string; name: string; role: Role; business: string | null }
export type Fields = Record<string, unknown>;
export const businesses = new Map([['CY','spidmax-cyber'],['WF','spidmax-wifi'],['WL','spidmax-wallet']]);
export const secret = () => randomBytes(32).toString('base64url');
export const digest = (kind: 'session' | 'code', value: string) => createHash('sha256').update(`${kind}:${value}`).digest();
export const fields = 'id,name,role,business';
export function uuid(value: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw new BadRequestException();
  return value.toLowerCase();
}
export function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new BadRequestException();
  return value.trim();
}
export function business(value: unknown) {
  if (typeof value !== 'string' || ![...businesses.values()].includes(value)) throw new BadRequestException();
  return value;
}
export function allow(actor: Actor, ...roles: Role[]) {
  if (!roles.includes(actor.role) || (actor.role !== 'owner' && !actor.business)) throw new ForbiddenException();
}
export async function transaction<T>(pool: Pool, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
}
export async function audit(db: PoolClient | Pool, actor: Actor | null, action: string, target: string | null = null, detail: Fields = {}) {
  await db.query('INSERT INTO confetti_v2.ops_audit(actor_id,action,target,detail) VALUES($1,$2,$3,$4)',[actor?.id,action,target,detail]);
}
export async function authenticate(db: PoolClient | Pool, hash: Buffer, lock = false): Promise<Actor> {
  const result = await db.query<Actor>(`SELECT ${fields} FROM confetti_v2.ops_account WHERE session_hash=$1
    AND revoked_at IS NULL AND session_until>clock_timestamp() ${lock ? 'FOR UPDATE' : ''}`, [hash]);
  if (!result.rowCount) throw new UnauthorizedException();
  return result.rows[0];
}

async function lockPayment(db: PoolClient, id: string) {
  const payment = await db.query(`SELECT provider_reference FROM confetti_v2.payments WHERE id=$1 AND NOT is_simulated FOR UPDATE`, [uuid(id)]);
  if (!payment.rowCount) throw new NotFoundException();
  const previous = await db.query('SELECT business,source FROM confetti_v2.ops_binding WHERE payment_id=$1',[id]);
  return {reference:payment.rows[0].provider_reference, old:previous.rows[0]};
}
async function bind(db: PoolClient, id: string, slug: string | null, source: string) {
  await db.query(`INSERT INTO confetti_v2.ops_binding(payment_id,business,source) VALUES($1,$2,$3)
    ON CONFLICT(payment_id) DO UPDATE SET business=excluded.business,source=excluded.source`,[id,slug,source]);
}
export async function assign(db: PoolClient, actor: Actor, id: string, input: Fields) {
  allow(actor,'owner');
  const slug = input.business === null ? null : business(input.business);
  const reason = text(input.reason,250);
  const {old} = await lockPayment(db,id);
  await bind(db,id,slug,'manual');
  await audit(db,actor,'assign',id,{old:old ?? null,business:slug,reason});
  return {ok:true};
}

// Server integration only. Caller authenticates the evidence and supplies ALL
// transaction-specific merchant codes in the canonical payment transaction.
export async function bindTrustedMetadata(db: PoolClient, id: string, reference: string, codes: readonly string[]) {
  if (!codes.length) return;
  const {reference:canonical,old} = await lockPayment(db,id);
  const slug = businesses.get(codes[0]);
  const valid = !!reference && canonical === reference && slug && codes.every(code => code === codes[0]);
  if (old?.source === 'conflict' || (valid && old?.business === slug)) return;
  const next = valid && !old ? slug! : null;
  const source = next ? 'metadata' : 'conflict';
  await bind(db,id,next,source);
  await audit(db,null,source,id,{old:old ?? null,business:next});
}
