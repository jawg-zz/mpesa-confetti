import { ConflictException, BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { allow, audit, business, digest, fields, secret, text, transaction, uuid, type Actor, type Fields } from './store';
import { changeShift } from './reporting';

export const cookieName = '__Host-confetti_ops';
const lifetime = 12*60*60;
export function cookie(token = '') {
  return `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${token ? lifetime : 0}`;
}
export function session(header = '') {
  const matches = header.split(';').map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
  const token = matches[0]?.slice(cookieName.length+1);
  if (matches.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new UnauthorizedException();
  return digest('session',token);
}
export async function login(pool: Pool, code: unknown) {
  const token = secret();
  const actor = await transaction(pool,async db => {
    const hash = typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code) ? digest('code',code) : null;
    const result = await db.query<Actor>(`UPDATE confetti_v2.ops_account SET code_hash=NULL,code_until=NULL,
      session_hash=$2,session_until=clock_timestamp()+$3*interval '1 second'
      WHERE code_hash=$1 AND revoked_at IS NULL AND code_until>clock_timestamp() RETURNING ${fields}`,
      [hash,digest('session',token),lifetime]);
    const actor = result.rows[0] ?? null;
    await audit(db,actor,actor ? 'login' : 'login-failed');
    return actor;
  });
  if (!actor) throw new UnauthorizedException();
  return {actor,token};
}
export async function issue(db: PoolClient, actor: Actor | null, input: Fields) {
  if (actor) allow(actor,'owner');
  else {
    await db.query('LOCK TABLE confetti_v2.ops_account IN SHARE ROW EXCLUSIVE MODE');
    if ((await db.query("SELECT 1 FROM confetti_v2.ops_account WHERE role='owner' LIMIT 1")).rowCount) throw new ConflictException();
  }
  const role = actor ? text(input.role,10) : 'owner';
  if (!['owner','manager','cashier','screen'].includes(role) || (role==='owner' && input.business != null)) throw new BadRequestException();
  const slug = role==='owner' ? null : business(input.business);
  const id = randomUUID(), code = secret();
  await db.query(`INSERT INTO confetti_v2.ops_account(id,name,role,business,code_hash,code_until)
    VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '15 minutes')`,[id,text(input.name,80),role,slug,digest('code',code)]);
  await audit(db,actor,actor ? 'create' : 'bootstrap',id,{role,business:slug});
  return {id,code};
}
export async function rotate(db: PoolClient, actor: Actor | null, target: string, revoke: boolean) {
  const id = uuid(target);
  if (actor) allow(actor,'owner');
  if (actor?.id === id && revoke) throw new ConflictException();
  const result = await db.query<Actor>(`SELECT ${fields} FROM confetti_v2.ops_account WHERE id=$1 AND revoked_at IS NULL FOR UPDATE`,[id]);
  const account = result.rows[0];
  if (!account || (!actor && (account.role !== 'owner' || revoke))) throw new NotFoundException();
  if (revoke && account.role === 'cashier' && (await db.query('SELECT 1 FROM confetti_v2.ops_shift WHERE account_id=$1 AND closed_at IS NULL',[id])).rowCount) {
    await changeShift(db,account,true);
  }
  const code = revoke ? null : secret();
  await db.query(`UPDATE confetti_v2.ops_account SET session_hash=NULL,session_until=NULL,code_hash=$2,
    code_until=CASE WHEN $3 THEN NULL ELSE clock_timestamp()+interval '15 minutes' END,
    revoked_at=CASE WHEN $3 THEN clock_timestamp() END WHERE id=$1`,[id,code && digest('code',code),revoke]);
  await audit(db,actor,revoke ? 'revoke' : actor ? 'rotate' : 'recover',id);
  return code ? {id,code} : {ok:true};
}
