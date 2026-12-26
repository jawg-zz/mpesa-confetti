import { Module, Controller, Get, Injectable, Post, Body, Headers, Param, Sse, UnauthorizedException, BadRequestException, NotFoundException, ConflictException, OnModuleDestroy } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { Pool } from 'pg';
import { validateCreatePayment, type CreatePaymentRequest, type PaymentStatus } from '@confetti/contracts';
import { hasValidBearer } from './auth/bearer';
import { PaymentEvents } from './payments/events';
import { MemoryPaymentRepository } from './payments/memory.repository';
import { PostgresPaymentRepository } from './payments/postgres.repository';
import { applyV2Migrations } from './payments/migrations';
import type { PaymentRepository } from './payments/repository';

const PAYMENT_REPOSITORY = 'PAYMENT_REPOSITORY';
const memoryStorage = process.env.CONFETTI_V2_STORAGE === 'memory';
if (!memoryStorage && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required unless the explicit local memory test adapter is selected.');
if (memoryStorage && process.env.NODE_ENV === 'staging') throw new Error('The in-memory adapter is forbidden in staging; configure PostgreSQL.');
const pool = memoryStorage ? null : new Pool({ connectionString: process.env.DATABASE_URL });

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
  async onModuleDestroy() { await pool?.end(); }
}

function authorizeAdmin(authorization?: string) {
  if (!hasValidBearer(authorization, process.env.CONFETTI_V2_ADMIN_TOKEN)) throw new UnauthorizedException({ error: 'unauthorized', message: 'A configured v2 admin bearer token is required.' });
}

@Controller('health') class HealthController { @Get() health() { return { status: 'ok', mode: 'development' }; } }
@Controller('payments') class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}
  @Get() list() { return this.payments.list(); }
  @Sse('events') events(): Observable<MessageEvent> { return this.payments.stream(); }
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
@Controller('admin') class AdminController {
  @Get('status') status(@Headers('authorization') authorization?: string) {
    authorizeAdmin(authorization);
    return { status: 'ok', service: 'confetti-v2-api' };
  }
}

const migrationProvider = {
  provide: 'V2_MIGRATIONS_READY',
  useFactory: async () => {
    if (process.env.CONFETTI_V2_STORAGE !== 'memory') await applyV2Migrations(pool!);
    return true;
  },
};
const repositoryProvider = {
  provide: PAYMENT_REPOSITORY,
  useFactory: (_migrationsReady: boolean): PaymentRepository => memoryStorage
    ? new MemoryPaymentRepository()
    : new PostgresPaymentRepository(pool!),
  inject: ['V2_MIGRATIONS_READY'],
};
@Module({
  controllers: [HealthController, PaymentsController, AdminController],
  providers: [repositoryProvider, migrationProvider, PaymentEvents, { provide: PaymentsService, useFactory: (repo: PaymentRepository, events: PaymentEvents) => new PaymentsService(repo, events), inject: [PAYMENT_REPOSITORY, PaymentEvents] }],
}) export class AppModule {}
