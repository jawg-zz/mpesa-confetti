import { BadRequestException, ConflictException, Controller, Get, HttpCode, HttpException, Inject, Logger,
  NotFoundException, Param, Post, Req, UnauthorizedException, UseGuards, type CanActivate, type ExecutionContext,
  type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import { hasValidBearer } from '../auth/bearer';
import { accessClientKey } from '../auth/access-attempt-limiter';
import { PostgresAccessAttemptLimiter } from '../auth/postgres-access-limiter';
import { resolveTrustedProxyHops } from '../auth/trusted-proxy';
import { transaction, uuid } from '../operations/store';
import { bind, parseBinding } from './binding';
import { Fulfilment, type AdminScope, type Merchant, type Send } from './index';
import { merchant } from './eligibility';
import { resolveMatch } from './resolver';

interface Request extends IncomingMessage { params: { merchant:string }; body:unknown; scope:AdminScope }
const strong = (s?: string): s is string => !!s && /^[\x21-\x7e]{32,256}$/.test(s);
const prefix = (m: Merchant) => `CONFETTI_V2_FULFILMENT_${m.slice(8).toUpperCase()}`;

export class FulfilmentRuntime implements OnApplicationBootstrap, OnModuleDestroy {
  readonly service?: Fulfilment;
  private readonly credentials = new Map<Merchant,string>();
  private readonly admin?: string;
  private readonly hops: number = 0;
  private readonly limiter?: PostgresAccessAttemptLimiter;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private stopped = false;

  constructor(readonly pool: Pool | null, env: NodeJS.ProcessEnv = {}, send?: Send) {
    if (env.CONFETTI_V2_FULFILMENT_ENABLED !== 'true') return;
    const admin = env.CONFETTI_V2_ADMIN_TOKEN;
    if (!pool || env.NODE_ENV !== 'production' || env.CONFETTI_V2_REAL_PAYMENTS !== 'true'
      || env.CONFETTI_V2_OPERATIONS_ENABLED !== 'true' || !strong(admin) || admin === env.CONFETTI_V2_READ_TOKEN)
      throw new Error('Fulfilment requires live production PostgreSQL, operations and independent admin credentials');
    this.service = new Fulfilment(pool,resolveMatch,env,send);
    this.admin = admin;
    this.hops = resolveTrustedProxyHops(env);
    this.limiter = new PostgresAccessAttemptLimiter(pool,120,60000);
    const used = new Set([admin,env.CONFETTI_V2_READ_TOKEN]);
    for (const slug of this.service.enabled) {
      const token = env[`${prefix(slug)}_TOKEN`], key = env[`${prefix(slug)}_KEY`];
      if (!strong(token) || token === key || used.has(token) || used.has(key)) throw new Error('Independent fulfilment credentials required');
      used.add(token); used.add(key);
      this.credentials.set(slug,token);
    }
    if (!this.credentials.size) throw new Error('No fulfilment destinations enabled');
  }

  readonly onSettlement = async (tx: PoolClient, paymentId: string, inboxId?: number | string) =>
    this.service ? this.service.onSettlement(tx,paymentId,inboxId) : 'disabled';

  async authorize(req: Request): Promise<AdminScope> {
    if (!this.service || !this.limiter) throw new NotFoundException();
    const attempt = await this.limiter.tryAcquire(`fulfilment:${accessClientKey(req,this.hops)}`);
    if (!attempt.allowed) throw new HttpException('Too many attempts',429);
    const slug = req.params.merchant, h = req.headers;
    if (!merchant(slug) || h.origin !== undefined || h.cookie !== undefined || h.referer !== undefined
      || Object.keys(h).some(k => k.startsWith('sec-fetch-')) || !hasValidBearer(h.authorization,this.admin)
      || typeof h['x-fulfilment-token'] !== 'string' || !hasValidBearer(`Bearer ${h['x-fulfilment-token']}`,this.credentials.get(slug))) {
      await this.pool!.query(`INSERT INTO confetti_v2.ops_audit(action,detail) VALUES('fulfilment-denied','{}')`);
      throw new UnauthorizedException();
    }
    if (req.method === 'POST' && h['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new BadRequestException();
    return { actorId:`server-${slug}`, merchant:slug, admin:true };
  }

  onApplicationBootstrap() {
    if (!this.service || this.timer) return;
    const tick = () => {
      this.pending = this.service!.runOne().then(() => {}, () => { Logger.error('Fulfilment worker database failure'); })
        .finally(() => { if (!this.stopped) this.timer = setTimeout(tick,1000).unref(); });
    };
    this.timer = setTimeout(tick,1000).unref();
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pending;
  }
}

export const fulfilmentProvider = (pool: Pool | null) => ({ provide:FulfilmentRuntime,
  inject:['V2_MIGRATIONS_READY'], useFactory:() => new FulfilmentRuntime(pool,process.env) });

export class FulfilmentGuard implements CanActivate {
  constructor(@Inject(FulfilmentRuntime) private readonly runtime: FulfilmentRuntime) {}
  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp(), req = http.getRequest<Request>();
    http.getResponse<ServerResponse>().setHeader('Cache-Control','private, no-store');
    req.scope = await this.runtime.authorize(req);
    return true;
  }
}

function empty(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new BadRequestException();
}

@Controller('admin/fulfilment/:merchant')
@UseGuards(FulfilmentGuard)
export class FulfilmentController {
  constructor(@Inject(FulfilmentRuntime) private readonly runtime: FulfilmentRuntime) {}
  @Get('jobs') list(@Req() req: Request) { return this.runtime.service!.list(req.scope); }
  @Get('jobs/:id') async status(@Req() req: Request, @Param('id') id: string) {
    const result = await this.runtime.service!.status(req.scope,uuid(id));
    if (!result) throw new NotFoundException();
    return result;
  }
  @Post('jobs/:id/retry') @HttpCode(200) async retry(@Req() req: Request, @Param('id') id: string) {
    empty(req.body);
    const result = await this.runtime.service!.retry(req.scope,uuid(id));
    if (!result) throw new NotFoundException();
    return result;
  }
  @Post('invoices/:reference/bind') @HttpCode(200) bind(@Req() req: Request,@Param('reference') ref: string) {
    return this.change(req.scope,ref,parseBinding(req.scope,req.body));
  }
  @Post('invoices/:reference/revoke') @HttpCode(200) revoke(@Req() req: Request,@Param('reference') ref: string) {
    empty(req.body);
    return this.change(req.scope,ref,null);
  }
  private async change(scope: AdminScope, ref: string, input: ReturnType<typeof parseBinding> | null) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(ref)) throw new BadRequestException();
    const outcome = await transaction(this.runtime.pool!,tx => bind(tx,this.runtime.service!,scope,ref,input));
    // Commit audit and permanent invalidation even when returning a conflict.
    if (outcome === 'missing') throw new NotFoundException();
    if (outcome === 'conflict') throw new ConflictException();
    return { outcome };
  }
}
