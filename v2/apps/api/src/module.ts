import { Module, Controller, Get, Injectable, Post, Body, Headers, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { validateCreatePayment, type CreatePaymentRequest, type PaymentSummary } from '@confetti/contracts';
import { hasValidBearer } from './auth/bearer';

@Injectable()
class PaymentsService {
  private readonly rows: PaymentSummary[] = [];
  list(): PaymentSummary[] { return [...this.rows]; }
  create(request: CreatePaymentRequest): PaymentSummary {
    const item: PaymentSummary = { id: crypto.randomUUID(), status: 'pending', method: request.method, amountMinor: request.amountMinor, currency: 'KES', payerLabel: null, createdAt: new Date().toISOString() };
    this.rows.unshift(item);
    return item;
  }
}
@Controller('health') class HealthController { @Get() health() { return { status: 'ok', mode: 'development' }; } }
@Controller('payments') class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}
  @Get() list() { return this.payments.list(); }
  @Post() create(@Body() body: unknown) {
    if (!validateCreatePayment(body)) throw new BadRequestException({ error: 'invalid-payment', message: 'Provide a valid method, amountMinor, and matching contact detail.' });
    // No provider is called by this foundation: creating a draft remains local and pending.
    return this.payments.create(body);
  }
}
@Controller('admin') class AdminController {
  @Get('status') status(@Headers('authorization') authorization?: string) {
    const expected = process.env.CONFETTI_V2_ADMIN_TOKEN;
    if (!hasValidBearer(authorization, expected)) throw new UnauthorizedException({ error: 'unauthorized', message: 'A configured v2 admin bearer token is required.' });
    return { status: 'ok', service: 'confetti-v2-api' };
  }
}
@Module({ controllers: [HealthController, PaymentsController, AdminController], providers: [PaymentsService] }) export class AppModule {}
