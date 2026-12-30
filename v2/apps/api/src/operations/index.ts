import { BadRequestException, Controller, ForbiddenException, Get, HttpException, Inject, Module, Param, Post, Req, Res,
  ServiceUnavailableException, UnauthorizedException, UseGuards, type CanActivate, type DynamicModule, type ExecutionContext } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import { accessClientKey } from '../auth/access-attempt-limiter';
import { PostgresAccessAttemptLimiter } from '../auth/postgres-access-limiter';
import { resolveTrustedProxyHops } from '../auth/trusted-proxy';
import { buildClearedReadAccessCookie, getReadToken, validateReadTokenConfig } from '../auth/read-access.guard';
import { hasValidBearer } from '../auth/bearer';
import { allow, assign, audit, authenticate, fields, transaction, type Actor, type Fields } from './store';
import { cookie, issue, login, rotate, session } from './accounts';
import { changeShift, exportCsv, payments, report, shifts, verify } from './reporting';
import { OperationsStreams } from './streams';
export { bindTrustedMetadata } from './store';

interface Request extends IncomingMessage { body: Fields; query: Fields; actor: Actor; hash: Buffer }
const DATABASE = Symbol('operations-db');
const ORIGIN = Symbol('operations-origin');

export function activation(env: NodeJS.ProcessEnv) {
  if (env.CONFETTI_V2_OPERATIONS_ENABLED !== 'true') return null;
  const origin = env.CONFETTI_V2_OPERATIONS_ORIGIN;
  const admin = env.CONFETTI_V2_ADMIN_TOKEN;
  const read = env.CONFETTI_V2_READ_TOKEN?.trim();
  if (!read || !admin || admin.trim().length < 24 || !origin || !origin.startsWith('https://') || new URL(origin).origin !== origin)
    throw new Error('Operations requires protected legacy reads, independent admin token and exact HTTPS origin');
  validateReadTokenConfig(read,admin);
  return origin;
}
export function browserWrite(req: Pick<Request,'headers'|'body'>, origin: string) {
  if (req.headers.origin !== origin || req.headers['x-confetti-intent'] !== 'operations'
    || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new ForbiddenException();
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new BadRequestException();
}
export class OperationsGuard implements CanActivate {
  private readonly limiter: PostgresAccessAttemptLimiter;
  private readonly hops = resolveTrustedProxyHops();
  constructor(@Inject(DATABASE) private readonly pool: Pool, @Inject(ORIGIN) private readonly origin: string) {
    this.limiter = new PostgresAccessAttemptLimiter(pool,10,60_000);
  }
  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>(), res = http.getResponse<ServerResponse>();
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    if (!getReadToken() || activation(process.env) !== this.origin) throw new ServiceUnavailableException();
    const handler = context.getHandler();
    const server = handler === OperationsController.prototype.bootstrap;
    const entering = handler === OperationsController.prototype.enter;
    if (req.headers.origin !== undefined && req.headers.origin !== this.origin) throw new ForbiddenException();
    if (req.method === 'POST' && !server) browserWrite(req,this.origin);
    if (server || entering) {
      const attempt = await this.limiter.tryAcquire(`ops:${server ? 'admin' : 'login'}:${accessClientKey(req,this.hops)}`);
      if (!attempt.allowed) {
        res.setHeader('Retry-After',String(attempt.retryAfterSeconds));
        throw new HttpException('Too many attempts',429);
      }
      if (server && (req.headers.origin !== undefined || !hasValidBearer(req.headers.authorization,process.env.CONFETTI_V2_ADMIN_TOKEN))) {
        await audit(this.pool,null,'bootstrap-denied');
        throw new UnauthorizedException();
      }
      return true;
    }
    req.hash = session(req.headers.cookie);
    req.actor = await authenticate(this.pool,req.hash);
    return true;
  }
}

@Controller('operations')
@UseGuards(OperationsGuard)
export class OperationsController {
  constructor(@Inject(DATABASE) private readonly pool: Pool, @Inject(OperationsStreams) private readonly streams: OperationsStreams) {}
  private mutate<T>(req: Request, fn: (db: PoolClient, actor: Actor) => Promise<T>) {
    return transaction(this.pool,async db => fn(db,await authenticate(db,req.hash,true)));
  }
  @Post('bootstrap') bootstrap(@Req() req: Request) {
    if (!req.body || typeof req.body !== 'object') throw new BadRequestException();
    const id = req.body.ownerId;
    if (id !== undefined && typeof id !== 'string') throw new BadRequestException();
    return transaction(this.pool,async db => id !== undefined ? rotate(db,null,id,false) : issue(db,null,req.body));
  }
  @Post('login') async enter(@Req() req: Request,@Res({passthrough:true}) res: ServerResponse) {
    const {actor,token} = await login(this.pool,req.body.code);
    res.setHeader('Set-Cookie',[cookie(token),buildClearedReadAccessCookie()]);
    return actor;
  }
  @Get('me') me(@Req() req: Request) { return req.actor; }
  @Post('logout') async logout(@Req() req: Request,@Res({passthrough:true}) res: ServerResponse) {
    await this.mutate(req,async (db,actor) => {
      await db.query('UPDATE confetti_v2.ops_account SET session_hash=NULL,session_until=NULL WHERE id=$1',[actor.id]);
      await audit(db,actor,'logout');
    });
    res.setHeader('Set-Cookie',[cookie(),buildClearedReadAccessCookie()]);
    return {ok:true};
  }
  @Get('accounts') async accounts(@Req() req: Request) {
    allow(req.actor,'owner');
    return (await this.pool.query(`SELECT ${fields},revoked_at AS "revokedAt" FROM confetti_v2.ops_account ORDER BY name,id`)).rows;
  }
  @Post('accounts') create(@Req() req: Request) { return this.mutate(req,(db,a) => issue(db,a,req.body)); }
  @Post('accounts/:id/code') code(@Req() req: Request,@Param('id') id: string) { return this.mutate(req,(db,a) => rotate(db,a,id,false)); }
  @Post('accounts/:id/revoke') revoke(@Req() req: Request,@Param('id') id: string) { return this.mutate(req,(db,a) => rotate(db,a,id,true)); }
  @Get('audit') async history(@Req() req: Request) {
    allow(req.actor,'owner');
    return (await this.pool.query('SELECT at,actor_id AS "actorId",action,target,detail FROM confetti_v2.ops_audit ORDER BY id DESC LIMIT 100')).rows;
  }
  @Post('payments/:id/assign') assignment(@Req() req: Request,@Param('id') id: string) {
    return this.mutate(req,(db,a) => assign(db,a,id,req.body));
  }
  @Get('payments') list(@Req() req: Request) { return payments(this.pool,req.actor,req.query); }
  @Get('payments/:id') detail(@Req() req: Request,@Param('id') id: string) { return verify(this.pool,req.actor,id); }
  @Get('report') summary(@Req() req: Request) { return report(this.pool,req.actor,req.query); }
  @Get('export.csv') async csv(@Req() req: Request,@Res({passthrough:true}) res: ServerResponse) {
    const data = await exportCsv(this.pool,req.actor,req.query);
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="payments.csv"');
    return data;
  }
  @Get('shifts') historyShifts(@Req() req: Request) { return shifts(this.pool,req.actor); }
  @Post('shifts/open') open(@Req() req: Request) { return this.mutate(req,(db,a) => changeShift(db,a,false)); }
  @Post('shifts/close') close(@Req() req: Request) { return this.mutate(req,(db,a) => changeShift(db,a,true)); }

  @Get('events') events(@Req() req: Request,@Res() res: ServerResponse) {
    this.streams.open(req.actor,req.hash,res);
  }
}

@Module({})
export class OperationsModule {
  static register(pool: Pool | null): DynamicModule {
    const origin = activation(process.env);
    if (!origin) return {module:OperationsModule};
    if (!pool) throw new Error('Operations requires PostgreSQL');
    return {module:OperationsModule,controllers:[OperationsController],providers:[OperationsGuard,
      {provide:OperationsStreams,useFactory:() => new OperationsStreams(pool)},
      {provide:DATABASE,useValue:pool},{provide:ORIGIN,useValue:origin}]};
  }
}
