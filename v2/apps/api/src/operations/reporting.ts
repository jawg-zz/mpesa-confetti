import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { allow, audit, business, text, uuid, type Actor, type Fields } from './store';

type Db = Pool | PoolClient;
const effective = `(CASE WHEN p.status='succeeded' THEN coalesce(p.settled_at,p.first_confirmed_at,p.created_at) ELSE p.created_at END)`;
const publicColumns = `p.id,p.status,p.amount_minor::float8 AS "amountMinor",p.currency,p.method,p.created_at AS "createdAt"`;
const staffColumns = `${publicColumns},b.business,p.payer_label AS "payerLabel",p.provider_reference AS "providerReference",
  p.provider_transaction AS "providerTransaction",${effective} AS "effectiveAt"`;
const zone = "'Africa/Nairobi'";
function day(input: unknown) {
  if (typeof input !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(Date.parse(input))
      || new Date(input).toISOString().slice(0,10) !== input) throw new BadRequestException();
  return input;
}
function integer(input: unknown, min: number, max: number, fallback: number) {
  if (input === undefined) return fallback;
  if (typeof input !== 'string' || !/^\d{1,5}$/.test(input) || +input < min || +input > max) throw new BadRequestException();
  return +input;
}
// Shared by list, verification, snapshots, reports, shifts and exports. Never
// accept a requested business instead of the authenticated tenant predicate.
function scope(actor: Actor, query: Fields, list = false) {
  allow(actor,'owner','manager','cashier','screen');
  const filters = ['business','from','to','method','status','customer','ref'];
  if (list) filters.push('limit','offset');
  if (actor.role === 'screen' && Object.keys(query).length) throw new ForbiddenException();
  if (Object.keys(query).some(key => !filters.includes(key))) throw new BadRequestException();
  const values: unknown[] = [];
  const param = (value: unknown) => `$${values.push(value)}`;
  const conditions = ['NOT p.is_simulated'];
  if (actor.role !== 'owner') {
    if (query.business !== undefined && query.business !== actor.business) throw new ForbiddenException();
    conditions.push(`b.business=${param(actor.business)}`);
  } else if (query.business !== undefined) {
    conditions.push(query.business === 'unassigned' ? 'b.business IS NULL' : `b.business=${param(business(query.business))}`);
  }
  if (actor.role === 'screen') conditions.push("p.status='succeeded'");
  if (query.from !== undefined) conditions.push(`${effective} >= (${param(day(query.from))}::date::timestamp AT TIME ZONE ${zone})`);
  if (query.to !== undefined) conditions.push(`${effective} < ((${param(day(query.to))}::date+1)::timestamp AT TIME ZONE ${zone})`);
  if (query.from && query.to && query.from > query.to) throw new BadRequestException();
  for (const [key,options] of [['method',['mpesa','card']],['status',['succeeded','pending','failed']]] as const) {
    const value = query[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) throw new BadRequestException();
    conditions.push(`p.${key}=${param(value)}`);
  }
  if (query.customer !== undefined) conditions.push(`strpos(lower(p.payer_label),lower(${param(text(query.customer,100))}))>0`);
  if (query.ref !== undefined) {
    const ref = param(text(query.ref,256));
    conditions.push(`(strpos(lower(p.provider_reference),lower(${ref}))>0 OR strpos(lower(p.provider_transaction),lower(${ref}))>0 OR strpos(p.id::text,lower(${ref}))>0)`);
  }
  return { values, param, sql:`FROM confetti_v2.payments p LEFT JOIN confetti_v2.ops_binding b ON p.id=b.payment_id WHERE ${conditions.join(' AND ')}` };
}
const order = `ORDER BY ${effective} DESC,p.id DESC`;
export async function payments(db: Db, actor: Actor, query: Fields) {
  const {sql,values,param} = scope(actor,query,true);
  const columns = actor.role === 'screen' ? publicColumns : staffColumns;
  return (await db.query(`SELECT ${columns} ${sql} ${order} LIMIT ${param(integer(query.limit,1,100,100))} OFFSET ${param(integer(query.offset,0,10000,0))}`,values)).rows;
}
export async function verify(db: Db, actor: Actor, id: string) {
  allow(actor,'owner','manager','cashier');
  const {sql,values,param} = scope(actor,{});
  const result = await db.query(`SELECT ${staffColumns} ${sql} AND p.id=${param(uuid(id))}`,values);
  if (!result.rowCount) throw new NotFoundException();
  return result.rows[0];
}
async function aggregate(db: Db, actor: Actor, query: Fields, shiftId?: string) {
  const {sql,values,param} = scope(actor,query);
  const interval = shiftId ? `AND EXISTS (SELECT 1 FROM confetti_v2.ops_shift s WHERE s.id=${param(shiftId)}
    AND s.account_id=${param(actor.id)} AND ${effective}>=s.opened_at AND ${effective}<s.closed_at)` : '';
  const {rows} = await db.query(`WITH scoped AS (
      SELECT p.status,p.amount_minor,p.method,b.business,to_char(${effective} AT TIME ZONE ${zone},'YYYY-MM-DD') AS day ${sql} ${interval}
    ) SELECT grouping(day,method,business) AS kind,day,method,business,count(*)::float8 AS count,
      count(*) FILTER(WHERE status='succeeded')::float8 AS succeeded,
      count(*) FILTER(WHERE status='pending')::float8 AS pending,
      count(*) FILTER(WHERE status='failed')::float8 AS failed,
      coalesce(sum(amount_minor) FILTER(WHERE status='succeeded'),0)::float8 AS "totalMinor"
    FROM scoped GROUP BY GROUPING SETS ((),(day),(method),(business)) ORDER BY day,method,business`,values);
  const {count,succeeded,pending,failed,totalMinor} = rows.find(row => row.kind === 7);
  if (!Number.isSafeInteger(totalMinor)) throw new PayloadTooLargeException();
  const group = (kind: number, key: string, name = key) => rows.filter(row => row.kind === kind)
    .map(row => ({[name]:row[key],count:row.count,totalMinor:row.totalMinor}));
  return {count,succeeded,pending,failed,totalMinor,trend:group(3,'day','date'),methods:group(5,'method'),businesses:group(6,'business')};
}
export function report(db: Db, actor: Actor, query: Fields) {
  allow(actor,'owner','manager');
  return aggregate(db,actor,query);
}
export function csvCell(value: unknown) {
  const clean = String(value ?? '').replace(/[\x00-\x1f\x7f]/g,' ');
  const prefix = /^\s*[=+@\-＝＋＠－]/u.test(clean) ? "'" : '';
  return `"${prefix}${clean.replace(/"/g,'""')}"`;
}
export async function exportCsv(db: Db, actor: Actor, query: Fields) {
  allow(actor,'owner','manager');
  const {sql,values} = scope(actor,query);
  const columns = ['id','business','createdAt','method','status','currency','amountMinor','payerLabel','providerReference'];
  const {rows} = await db.query(`SELECT ${publicColumns},b.business,left(p.payer_label,256) AS "payerLabel",
    left(p.provider_reference,256) AS "providerReference" ${sql} ${order} LIMIT 5001`,values);
  if (rows.length > 5000) throw new PayloadTooLargeException();
  await audit(db,actor,'export',null,{count:rows.length,business:actor.business ?? query.business ?? null});
  return [columns.join(','),...rows.map(row => columns.map(key => csvCell(key==='createdAt' ? row[key].toISOString() : row[key])).join(','))].join('\r\n')+'\r\n';
}
const shiftFields = 'id,account_id AS "accountId",business,opened_at AS "openedAt",closed_at AS "closedAt",report';
export async function shifts(db: Db, actor: Actor) {
  allow(actor,'owner','manager','cashier');
  return (await db.query(`SELECT ${shiftFields} FROM confetti_v2.ops_shift WHERE ($1::text IS NULL OR business=$1)
    AND ($2::uuid IS NULL OR account_id=$2) ORDER BY opened_at DESC LIMIT 100`,[actor.business,actor.role === 'cashier' ? actor.id : null])).rows;
}
export async function changeShift(db: PoolClient, actor: Actor, close: boolean) {
  allow(actor,'cashier');
  const result = close ? await db.query(`UPDATE confetti_v2.ops_shift SET closed_at=clock_timestamp(),report='{}'
    WHERE account_id=$1 AND closed_at IS NULL RETURNING ${shiftFields}`,[actor.id]) :
    await db.query(`INSERT INTO confetti_v2.ops_shift(id,account_id,business) VALUES($1,$2,$3)
      ON CONFLICT DO NOTHING RETURNING ${shiftFields}`,[randomUUID(),actor.id,actor.business]);
  if (!result.rowCount) throw new ConflictException();
  const shift = result.rows[0];
  if (close) {
    shift.report = await aggregate(db,actor,{},shift.id);
    await db.query('UPDATE confetti_v2.ops_shift SET report=$1 WHERE id=$2',[shift.report,shift.id]);
  }
  await audit(db,actor,close ? 'close' : 'open',shift.id);
  return shift;
}
