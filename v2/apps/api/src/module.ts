import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { cookieName } from './operations/accounts';
import { FulfilmentController, FulfilmentGuard, FulfilmentRuntime, fulfilmentProvider } from './fulfilment/nest';
import { confirmationHook } from './payments/confirmation-hook';
import { OperationsModule } from './operations';
import { Header } from '@nestjs/common';
import { DeliveryStore } from './payments/delivery-store';
import { deliveryExceptions, deliveryHealth } from './payments/delivery-health';
import { Module, Controller, Delete, Get, Injectable, Patch, Post, Body, Headers, Param, Req, Res, Sse, HttpCode, UnauthorizedException, BadRequestException, NotFoundException, ConflictException, InternalServerErrorException, ServiceUnavailableException, HttpException, OnModuleDestroy, UseGuards, Inject } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { Pool } from 'pg';
import { validateCreatePayment, type CreatePaymentRequest, type PaymentStatus } from '@confetti/contracts';
import { hasValidBearer } from './auth/bearer';
import { AccessAttemptLimiter, SHARED_ACCESS_LIMITER, accessClientKey, accessRateLimiterBackend, type AccessAttemptRequestLike, type SharedAccessLimiter } from './auth/access-attempt-limiter';
import { createSharedAccessLimiter } from './auth/postgres-access-limiter';
import { READ_ACCESS_COOKIE, ReadAccessGuard, buildClearedReadAccessCookie, buildReadAccessCookie, getReadToken, matchesReadToken, type AccessResponseLike } from './auth/read-access.guard';
import { DEFAULT_TRUSTED_PROXY_HOPS, TRUSTED_PROXY_HOPS_TOKEN, resolveTrustedProxyHops } from './auth/trusted-proxy';
import { PaymentEvents } from './payments/events';
import { MemoryPaymentRepository } from './payments/memory.repository';
import { PostgresPaymentRepository } from './payments/postgres.repository';
import { applyV2Migrations } from './payments/migrations';
import type { PaymentRepository } from './payments/repository';
import { canonicalJsonEqual, deriveLagoUniqueKey, verifyLagoSignature } from './webhooks/lago-signature';
import { MemoryWebhookInboxRepository } from './webhooks/memory.repository';
import { PostgresWebhookInboxRepository } from './webhooks/postgres.repository';
import type { WebhookInboxRepository } from './webhooks/repository';
import { MemoryShadowPaymentRepository } from './payments/shadow.memory.repository';
import { PostgresShadowPaymentRepository } from './payments/shadow.postgres.repository';
import { ShadowPaymentsService } from './payments/shadow-payments.service';
import { ShadowPromotionService } from './payments/shadow-promotion.service';
import { ShadowProcessingWorker } from './payments/shadow-processing.worker';
import type { ShadowPaymentRepository } from './payments/shadow.repository';
import { lagoWebhooksEnabled, realPaymentsEnabled } from './config/runtime';
import { LagoGatewayClient } from './payments/lago-gateway.client';
import { PayRateLimitedError, RealPaymentsService, publicPayConfig } from './payments/real-payments.service';
import { LivePaymentProcessor } from './payments/live-payment.processor';
import { LivePaymentWorker, LiveReconcileWorker } from './payments/live-payment.worker';

const PAYMENT_REPOSITORY = 'PAYMENT_REPOSITORY';
const WEBHOOK_INBOX_REPOSITORY = 'WEBHOOK_INBOX_REPOSITORY';
const SHADOW_PAYMENT_REPOSITORY = 'SHADOW_PAYMENT_REPOSITORY';
export const REAL_PAYMENTS_SERVICE = 'REAL_PAYMENTS_SERVICE';
export const LAGO_GATEWAY_CLIENT = 'LAGO_GATEWAY_CLIENT';
const memoryStorage = process.env.CONFETTI_V2_STORAGE === 'memory';
if (!memoryStorage && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required unless the explicit local memory test adapter is selected.');
if (memoryStorage && process.env.NODE_ENV === 'staging') throw new Error('The in-memory adapter is forbidden in staging; configure PostgreSQL.');
const pool = memoryStorage ? null : new Pool({ connectionString: process.env.DATABASE_URL });
const deliveryStore = new DeliveryStore(pool ?? undefined);
// Single resolved trusted-proxy hop count shared by ReadAccessGuard,
// AccessController, and GET /api/health (see auth/trusted-proxy.ts).
const trustedProxyHops = resolveTrustedProxyHops();

@Injectable()
class PaymentsService implements OnModuleDestroy {
  constructor(private readonly payments: PaymentRepository, private readonly events: PaymentEvents) {}
  list() { return this.payments.list(); }
  get(id: string) { return this.payments.get(id); }
  async create(request: CreatePaymentRequest) {
    const payment = await this.payments.create(request);
    this.events.publish(payment);
    return payment;
  }
  async transition(id: string, status: Exclude<PaymentStatus, 'pending'>) {
    const payment = await this.payments.transition(id, status);
    if (payment) this.events.publish(payment);
    return payment;
  }
  stream(): Observable<MessageEvent> { return this.events.stream(); }
  hasCapacity(): boolean { return this.events.hasCapacity(); }
  canAccept(): boolean { return this.events.canAccept(); }
  async onModuleDestroy() { await pool?.end(); }
}

@Injectable()
class WebhookInboxService {
  constructor(private readonly inbox: WebhookInboxRepository) {}
  enqueue(input: Parameters<WebhookInboxRepository['enqueue']>[0]) { return this.inbox.enqueue(input); }
  stats() { return this.inbox.stats(); }
  claimPending(limit?: number) { return this.inbox.claimPending(limit); }
  markProcessed(id: number | string, result: string, error?: string | null) { return this.inbox.markProcessed(id, result, error); }
  markFailed(id: number | string, error?: string | null) { return this.inbox.markFailed?.(id, error); }
}

function webhookTypeFrom(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const field of ['webhookType', 'webhook_type', 'type', 'eventType', 'event_type']) {
    const candidate = record[field];
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return null;
}

function rawBodyFromRequest(request: { rawBody?: Buffer | string; body?: unknown }): Buffer | string | null {
  if (Buffer.isBuffer(request?.rawBody) && request.rawBody.length > 0) return request.rawBody;
  if (typeof request?.rawBody === 'string' && request.rawBody.length > 0) return request.rawBody;
  if (Buffer.isBuffer(request?.body) && request.body.length > 0) return request.body;
  if (typeof request?.body === 'string' && request.body.length > 0) return request.body;
  return null;
}

function authorizeAdmin(authorization?: string) {
  if (!hasValidBearer(authorization, process.env.CONFETTI_V2_ADMIN_TOKEN)) throw new UnauthorizedException({ error: 'unauthorized', message: 'A configured v2 admin bearer token is required.' });
}

// Defense in depth if the flag changes after a legacy process has booted.
// The actual ingress boundary is controller registration below, not a cookie.
@Injectable()
export class LegacyFeedGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    if (process.env.CONFETTI_V2_OPERATIONS_ENABLED !== 'true') return true;
    if (!getReadToken()) throw new ServiceUnavailableException();
    const request = context.switchToHttp().getRequest<{ headers: { cookie?: string } }>();
    return !request.headers.cookie?.split(';').some(part =>
      part.trim().startsWith(`${cookieName}=`) || part.trim().startsWith(`${READ_ACCESS_COOKIE}=`));
  }
}

@UseGuards(LegacyFeedGuard)
@Controller('access') export class AccessController {
  constructor(@Inject(SHARED_ACCESS_LIMITER) private readonly accessAttemptLimiter: SharedAccessLimiter | AccessAttemptLimiter, @Inject(TRUSTED_PROXY_HOPS_TOKEN) private readonly trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS) {}
  @Post() @HttpCode(200) async access(@Body() body: unknown, @Req() request: AccessAttemptRequestLike, @Res({ passthrough: true }) response: AccessResponseLike): Promise<{ required: boolean; unlocked: boolean }> {
    const expected = getReadToken();
    if (!expected) return { required: false, unlocked: true };
    const attempt = await this.accessAttemptLimiter.tryAcquire(accessClientKey(request, this.trustedProxyHops));
    if (!attempt.allowed) {
      response.setHeader('Retry-After', String(attempt.retryAfterSeconds));
      throw new HttpException({ error: 'access-rate-limited', message: 'Too many access attempts. Try again later.' }, 429);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { token?: unknown }).token !== 'string') {
      throw new BadRequestException({ error: 'invalid-access-request' });
    }
    const token = (body as { token: string }).token;
    if (!matchesReadToken(token, expected)) throw new UnauthorizedException({ error: 'read-access-required' });
    response.setHeader('Set-Cookie', buildReadAccessCookie(token));
    return { required: true, unlocked: true };
  }
  @Delete() remove(@Res({ passthrough: true }) response: AccessResponseLike) {
    response.setHeader('Set-Cookie', buildClearedReadAccessCookie());
    return { unlocked: false };
  }
}
@Controller('health') export class HealthController {
  constructor(@Inject(SHARED_ACCESS_LIMITER) private readonly sharedAccessLimiter?: SharedAccessLimiter | AccessAttemptLimiter, @Inject(TRUSTED_PROXY_HOPS_TOKEN) private readonly trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS) {}
  @Get() health() { return { status: 'ok', mode: memoryStorage ? 'development' : (process.env.NODE_ENV || 'development'), realPayments: realPaymentsEnabled(), rateLimiter: accessRateLimiterBackend(this.sharedAccessLimiter, memoryStorage ? 'memory' : 'postgres'), trustProxyHops: this.trustedProxyHops }; }
}
@UseGuards(LegacyFeedGuard, ReadAccessGuard)
@Controller('payments') class PaymentsController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}
  @Get() list() { return this.payments.list(); }
  @Sse('events') events(): Observable<MessageEvent> {
    if (!this.payments.hasCapacity()) throw new ServiceUnavailableException({ error: 'sse-capacity' });
    return this.payments.stream();
  }
  @Get(':id') async get(@Param('id') id: string) {
    const payment = await this.payments.get(id);
    if (!payment) throw new NotFoundException({ error: 'payment-not-found' });
    return payment;
  }
  @Post() create(@Body() body: unknown) {
    if (!validateCreatePayment(body)) throw new BadRequestException({ error: 'invalid-payment', message: 'Provide a valid method, amountMinor, and matching contact detail.' });
    return this.payments.create(body);
  }
  @Post(':id/sandbox-result') async sandboxResult(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_SANDBOX_SIMULATOR !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'sandbox-simulator-disabled' });
    }
    if (!body || typeof body !== 'object' || !['succeeded', 'failed'].includes(String((body as Record<string, unknown>).status))) {
      throw new BadRequestException({ error: 'invalid-sandbox-result', message: 'Sandbox result status must be succeeded or failed.' });
    }
    const payment = await this.payments.transition(id, (body as { status: 'succeeded' | 'failed' }).status);
    if (!payment) throw new ConflictException({ error: 'payment-transition-conflict' });
    return payment;
  }
}
@Controller('admin') export class AdminController {
  @Get('delivery-health') @Header('Cache-Control', 'no-store')
  delivery(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    return deliveryHealth(deliveryStore, realPaymentsEnabled()).then(report => ({ ...report, readProtected: !!getReadToken() }));
  }
  @Get('reconciliation-exceptions') @Header('Cache-Control', 'no-store')
  exceptions(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    return deliveryExceptions(deliveryStore);
  }
  constructor(@Inject(WebhookInboxService) private readonly webhookInbox: WebhookInboxService, @Inject(ShadowPaymentsService) private readonly shadowPayments: ShadowPaymentsService, @Inject(ShadowPromotionService) private readonly shadowPromotion: ShadowPromotionService) {}
  @Get('status') status(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    return { status: 'ok', service: 'confetti-v2-api' };
  }
  @Get('webhook-inbox') webhookInboxStats(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    return this.webhookInbox.stats();
  }
  @Get('shadow-payments') shadowPaymentList(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_LAGO_SHADOW_PROCESSING !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'shadow-processing-disabled' });
    }
    return this.shadowPayments.listRecent(20);
  }
  @Post('shadow-payments/process') @HttpCode(200) async processShadowPayments(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_LAGO_SHADOW_PROCESSING !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'shadow-processing-disabled' });
    }
    return this.shadowPayments.processPending(20);
  }
  @Get('shadow-payments/reconciliation') async shadowReconciliation(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_LAGO_SHADOW_PROCESSING !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'shadow-processing-disabled' });
    }
    return this.shadowPromotion.reconcile();
  }
  @Patch('shadow-payments/:id/method') async correctShadowPaymentMethod(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_LAGO_SHADOW_CORRECTION !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'shadow-method-correction-disabled' });
    }
    const payload = (body && typeof body === 'object' && !Array.isArray(body)) ? body as Record<string, unknown> : {};
    try {
      return await this.shadowPromotion.correctMethod(id, payload.method, payload.note);
    } catch (error) {
      const failure = error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
      const status = typeof failure?.status === 'number' ? failure.status : failure?.statusCode;
      const message = typeof failure?.message === 'string' && failure.message ? failure.message : undefined;
      if (status === 400 || failure?.code === 'invalid-method' || failure?.code === 'invalid-method-correction-note') {
        throw new BadRequestException({ error: typeof failure?.code === 'string' ? failure.code : 'invalid-method', message: message ?? 'Shadow payment method must be mpesa or card.' });
      }
      if (status === 404 || failure?.code === 'shadow-payment-not-found') {
        throw new NotFoundException({ error: 'shadow-payment-not-found', message: message ?? 'Shadow payment not found.' });
      }
      if (status === 409 || failure?.code === 'shadow-promotion-blocked' || failure?.code === 'shadow-promotion-conflict' || failure?.code === 'live-payment-exists') {
        throw new ConflictException({ error: typeof failure?.code === 'string' ? failure.code : 'shadow-promotion-conflict', message: message ?? 'Shadow payment method correction conflict.' });
      }
      throw error;
    }
  }
  @Post('shadow-payments/:id/promote') @HttpCode(200) async promoteShadowPayment(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    if (process.env.CONFETTI_V2_LAGO_PROMOTION !== 'true' || process.env.NODE_ENV === 'production') {
      throw new NotFoundException({ error: 'shadow-promotion-disabled' });
    }
    try {
      return await this.shadowPromotion.promote(id);
    } catch (error) {
      const failure = error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
      const status = typeof failure?.status === 'number' ? failure.status : failure?.statusCode;
      const message = typeof failure?.message === 'string' && failure.message ? failure.message : undefined;
      if (status === 404 || failure?.code === 'shadow-payment-not-found') {
        throw new NotFoundException({ error: 'shadow-payment-not-found', message: message ?? 'Shadow payment not found.' });
      }
      if (status === 409 || failure?.code === 'shadow-promotion-blocked' || failure?.code === 'shadow-promotion-conflict') {
        throw new ConflictException({ error: typeof failure?.code === 'string' ? failure.code : 'shadow-promotion-conflict', message: message ?? 'Shadow payment promotion conflict.' });
      }
      throw error;
    }
  }
}
// Lago headers: X-Lago-Signature, X-Lago-Signature-Algorithm (default jwt), X-Lago-Unique-Key
// (accepted for compatibility but unsigned, so ignored for type/payload/dedupe).
async function handleLagoWebhook(
  webhookInbox: WebhookInboxService,
  request: { rawBody?: Buffer | string; body?: unknown },
  signature?: string,
  signatureAlgorithm?: string,
  uniqueKeyHeader?: string,
) {
  if (!lagoWebhooksEnabled()) {
    throw new NotFoundException({ error: 'lago-webhooks-disabled' });
  }
  // X-Lago-Unique-Key is not signed, so it must not affect the stored
  // type, payload, or dedupe key. It is accepted (for compatibility)
  // and deliberately ignored here.
  void uniqueKeyHeader;
  const rawBody = rawBodyFromRequest(request);
  if (!rawBody) throw new BadRequestException({ error: 'missing-raw-body', message: 'A raw webhook body is required.' });
  const algorithm = String(signatureAlgorithm ?? 'jwt').trim().toLowerCase() || 'jwt';
  if (algorithm !== 'jwt') throw new UnauthorizedException({ error: 'invalid-lago-signature', message: 'Invalid Lago webhook signature.' });
  const publicKeyB64 = process.env.CONFETTI_V2_LAGO_PUBLIC_KEY_B64;
  if (!publicKeyB64) throw new UnauthorizedException({ error: 'invalid-lago-signature', message: 'Invalid Lago webhook signature.' });
  const decodedPublicKey = Buffer.from(publicKeyB64, 'base64').toString('utf8');
  const publicKey = decodedPublicKey.includes('-----BEGIN') ? decodedPublicKey : publicKeyB64;
  const event = verifyLagoSignature(signature, publicKey);
  if (event === null) throw new UnauthorizedException({ error: 'invalid-lago-signature', message: 'Invalid Lago webhook signature.' });
  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  // Bind the verified JWT event to the raw body: the parsed body must
  // be deeply equal (order-insensitive canonical JSON equality) to
  // payload.data decoded from the verified JWT. Malformed JSON and
  // any mismatch are rejected; only the verified event is stored.
  let parsedRawBody: unknown;
  try {
    parsedRawBody = JSON.parse(rawText) as unknown;
  } catch {
    throw new BadRequestException({ error: 'webhook-body-mismatch', message: 'Raw webhook body must be valid JSON matching the signed Lago event.' });
  }
  // Extremely deeply nested (but valid) JSON can overflow the stack
  // in the recursive canonical comparison. Treat any thrown error
  // as a body mismatch (400), never a 500, and do not store the body.
  let bodyMatches = false;
  try {
    bodyMatches = canonicalJsonEqual(parsedRawBody, event);
  } catch {
    throw new BadRequestException({ error: 'webhook-body-mismatch', message: 'Raw webhook body must deeply equal the signed Lago event.' });
  }
  if (!bodyMatches) {
    throw new BadRequestException({ error: 'webhook-body-mismatch', message: 'Raw webhook body must deeply equal the signed Lago event.' });
  }
  // webhook_type and the dedupe key derive solely from the verified
  // event -- never from the raw body or the unsigned unique-key header.
  const webhookType = webhookTypeFrom(event);
  const uniqueKey = deriveLagoUniqueKey(event);
  const payload = event;
  try {
    const result = await webhookInbox.enqueue({ provider: 'lago', uniqueKey, webhookType, payload });
    return result.duplicate ? { ok: true, duplicate: true } : { ok: true };
  } catch {
    throw new InternalServerErrorException({ error: 'webhook-store-failed', message: 'Failed to store the Lago webhook.' });
  }
}

@Controller('webhooks') export class LagoWebhookController {
  constructor(@Inject(WebhookInboxService) private readonly webhookInbox: WebhookInboxService) {}
  @Post('lago') @HttpCode(200) async lago(
    @Req() request: { rawBody?: Buffer | string; body?: unknown },
    @Headers('x-lago-signature') signature?: string,
    @Headers('x-lago-signature-algorithm') signatureAlgorithm?: string,
    @Headers('x-lago-unique-key') uniqueKeyHeader?: string,
  ) {
    return handleLagoWebhook(this.webhookInbox, request, signature, signatureAlgorithm, uniqueKeyHeader);
  }
}

// Legacy compatibility alias: POST /api/gateway/webhook is exactly the
// signed /api/webhooks/lago handler above (same raw body, verification
// findings/errors, and inbox enqueue; { ok: true } on success).
@Controller('gateway') export class GatewayWebhookController {
  constructor(@Inject(WebhookInboxService) private readonly webhookInbox: WebhookInboxService) {}
  @Post('webhook') @HttpCode(200) async webhook(
    @Req() request: { rawBody?: Buffer | string; body?: unknown },
    @Headers('x-lago-signature') signature?: string,
    @Headers('x-lago-signature-algorithm') signatureAlgorithm?: string,
    @Headers('x-lago-unique-key') uniqueKeyHeader?: string,
  ) {
    return handleLagoWebhook(this.webhookInbox, request, signature, signatureAlgorithm, uniqueKeyHeader);
  }
}

// Public real-payment intake. Gated by RealPaymentsService at request
// time (404 real-payments-disabled unless CONFETTI_V2_REAL_PAYMENTS is
// exactly "true"); initiation is rate-limited under "pay:<clientKey>".
// POST /api/payments remains the separate simulated admin/sandbox path.
@Controller('pay') export class PayController {
  constructor(
    @Inject(REAL_PAYMENTS_SERVICE) private readonly realPayments: RealPaymentsService,
    @Inject(TRUSTED_PROXY_HOPS_TOKEN) private readonly trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS,
  ) {}
  @Post() async initiate(
    @Body() body: unknown,
    @Req() request: AccessAttemptRequestLike,
    @Res({ passthrough: true }) response: AccessResponseLike,
  ) {
    try {
      return await this.realPayments.initiatePay(body, accessClientKey(request, this.trustedProxyHops));
    } catch (error) {
      if (error instanceof PayRateLimitedError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }
  @Get(':id') poll(@Param('id') id: string) {
    return this.realPayments.pollPay(id);
  }
}

@Controller('config') export class ConfigController {
  @Get() config() { return publicPayConfig(); }
}

const migrationProvider = {
  provide: 'V2_MIGRATIONS_READY',
  useFactory: async () => {
    if (process.env.CONFETTI_V2_STORAGE !== 'memory') await applyV2Migrations(pool!);
    return true;
  },
};
const webhookInboxRepositoryProvider = {
  provide: WEBHOOK_INBOX_REPOSITORY,
  useFactory: (_migrationsReady: boolean): WebhookInboxRepository => memoryStorage
    ? new MemoryWebhookInboxRepository()
    : new PostgresWebhookInboxRepository(pool!),
  inject: ['V2_MIGRATIONS_READY'],
};
const shadowPaymentRepositoryProvider = {
  provide: SHADOW_PAYMENT_REPOSITORY,
  useFactory: (_migrationsReady: boolean): ShadowPaymentRepository => memoryStorage
    ? new MemoryShadowPaymentRepository()
    : new PostgresShadowPaymentRepository(pool!),
  inject: ['V2_MIGRATIONS_READY'],
};
const repositoryProvider = {
  provide: PAYMENT_REPOSITORY,
  useFactory: (_migrationsReady: boolean, runtime: FulfilmentRuntime): PaymentRepository => memoryStorage
    ? new MemoryPaymentRepository()
    : new PostgresPaymentRepository(pool!, process.env.CONFETTI_V2_OPERATIONS_ENABLED === 'true'
      ? confirmationHook(runtime) : undefined),
  inject: ['V2_MIGRATIONS_READY', FulfilmentRuntime],
};
// Shared access limiter: PostgreSQL-backed whenever CONFETTI_V2_STORAGE
// is not the explicit memory adapter (memoryStorage), otherwise the
// in-memory wrapper. The Postgres limiter uses DB now() + one atomic upsert.
const sharedAccessLimiterProvider = {
  provide: SHARED_ACCESS_LIMITER,
  useFactory: (_migrationsReady: boolean): SharedAccessLimiter => createSharedAccessLimiter(pool, memoryStorage),
  inject: ['V2_MIGRATIONS_READY'],
};
const lagoGatewayProvider = {
  provide: LAGO_GATEWAY_CLIENT,
  useFactory: (_migrationsReady: boolean): LagoGatewayClient => new LagoGatewayClient({
    baseUrl: process.env.LAGO_URL,
    apiKey: process.env.LAGO_API_KEY,
    addOnCode: process.env.LAGO_ADD_ON_CODE,
  }),
  inject: ['V2_MIGRATIONS_READY'],
};
const realPaymentsServiceProvider = {
  provide: REAL_PAYMENTS_SERVICE,
  useFactory: (repo: PaymentRepository, events: PaymentEvents, gateway: LagoGatewayClient, limiter: SharedAccessLimiter): RealPaymentsService => new RealPaymentsService(repo, events, gateway, limiter),
  inject: [PAYMENT_REPOSITORY, PaymentEvents, LAGO_GATEWAY_CLIENT, SHARED_ACCESS_LIMITER],
};
const livePaymentProcessorProvider = {
  provide: LivePaymentProcessor,
  useFactory: (inbox: WebhookInboxRepository, payments: PaymentRepository, events: PaymentEvents): LivePaymentProcessor => new LivePaymentProcessor(inbox, payments, events),
  inject: [WEBHOOK_INBOX_REPOSITORY, PAYMENT_REPOSITORY, PaymentEvents],
};
const livePaymentWorkerProvider = {
  provide: LivePaymentWorker,
  useFactory: (processor: LivePaymentProcessor): LivePaymentWorker => new LivePaymentWorker(processor),
  inject: [LivePaymentProcessor],
};
const liveReconcileWorkerProvider = {
  provide: LiveReconcileWorker,
  useFactory: (payments: PaymentRepository, events: PaymentEvents, gateway: LagoGatewayClient): LiveReconcileWorker => new LiveReconcileWorker(payments, events, gateway, { delivery: deliveryStore }),
  inject: [PAYMENT_REPOSITORY, PaymentEvents, LAGO_GATEWAY_CLIENT],
};
// Live-payment workers are registered only when real payments are
// enabled at boot. Each worker additionally starts only when storage
// is not the explicit memory adapter, so tests/smoke never poll a
// gateway or the inbox unless real mode is deliberately enabled
// (against a fake gateway in tests). The pay/config controllers and
// the gated RealPaymentsService are always registered so the app
// boots with real payments off (the service 404s at request time).
const livePaymentProviders = realPaymentsEnabled()
  ? [livePaymentProcessorProvider, livePaymentWorkerProvider, liveReconcileWorkerProvider]
  : [];

// A merchant instance never mounts the global feed, SSE or cookie issuer.
// This also covers expired sessions, stale cookies and non-cookie credentials.
const legacyControllers = process.env.CONFETTI_V2_OPERATIONS_ENABLED === 'true'
  ? [] : [AccessController, PaymentsController];

@Module({
  imports: [OperationsModule.register(pool)],
  controllers: [FulfilmentController, HealthController, ...legacyControllers, AdminController, LagoWebhookController, GatewayWebhookController, PayController, ConfigController],
  providers: [LegacyFeedGuard, fulfilmentProvider(pool), FulfilmentGuard, sharedAccessLimiterProvider, repositoryProvider, webhookInboxRepositoryProvider, shadowPaymentRepositoryProvider, migrationProvider, PaymentEvents, { provide: TRUSTED_PROXY_HOPS_TOKEN, useValue: trustedProxyHops }, { provide: ReadAccessGuard, useFactory: (accessAttemptLimiter: SharedAccessLimiter, trustedHops: number) => new ReadAccessGuard(accessAttemptLimiter, trustedHops), inject: [SHARED_ACCESS_LIMITER, TRUSTED_PROXY_HOPS_TOKEN] }, { provide: PaymentsService, useFactory: (repo: PaymentRepository, events: PaymentEvents) => new PaymentsService(repo, events), inject: [PAYMENT_REPOSITORY, PaymentEvents] }, { provide: WebhookInboxService, useFactory: (repo: WebhookInboxRepository) => new WebhookInboxService(repo), inject: [WEBHOOK_INBOX_REPOSITORY] }, { provide: ShadowPaymentsService, useFactory: (inbox: WebhookInboxRepository, shadows: ShadowPaymentRepository) => new ShadowPaymentsService(inbox, shadows), inject: [WEBHOOK_INBOX_REPOSITORY, SHADOW_PAYMENT_REPOSITORY] }, { provide: ShadowPromotionService, useFactory: (shadows: ShadowPaymentRepository, payments: PaymentRepository) => new ShadowPromotionService(shadows, payments), inject: [SHADOW_PAYMENT_REPOSITORY, PAYMENT_REPOSITORY] }, { provide: ShadowProcessingWorker, useFactory: (shadowPayments: ShadowPaymentsService) => new ShadowProcessingWorker(shadowPayments), inject: [ShadowPaymentsService] }, lagoGatewayProvider, realPaymentsServiceProvider, ...livePaymentProviders],
}) export class AppModule {}
