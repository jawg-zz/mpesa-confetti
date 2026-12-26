import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ShadowPaymentsService } from './shadow-payments.service';
import type { ShadowPaymentRepository } from './shadow.repository';
import type { WebhookInboxRepository } from '../webhooks/repository';

export const SHADOW_PROCESSING_ENV = 'CONFETTI_V2_LAGO_SHADOW_PROCESSING';
export const SHADOW_PROCESSING_WORKER_ENV = 'CONFETTI_V2_LAGO_SHADOW_WORKER';
export const SHADOW_PROCESSING_POLL_ENV = 'CONFETTI_V2_LAGO_SHADOW_POLL_MS';
export const SHADOW_PROCESSING_POLL_DEFAULT_MS = 2000;
export const SHADOW_PROCESSING_POLL_MIN_MS = 500;
export const SHADOW_PROCESSING_POLL_MAX_MS = 60000;

/** Resolves the poll interval: default 2000ms, clamped to 500..60000ms. */
export function resolveShadowProcessingPollMs(
  raw: string | undefined = process.env[SHADOW_PROCESSING_POLL_ENV],
): number {
  if (raw === undefined || raw.trim() === '') return SHADOW_PROCESSING_POLL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return SHADOW_PROCESSING_POLL_DEFAULT_MS;
  return Math.min(
    SHADOW_PROCESSING_POLL_MAX_MS,
    Math.max(SHADOW_PROCESSING_POLL_MIN_MS, Math.floor(parsed)),
  );
}

/** Alias matching the env-var wording used by operators. */
export const resolveShadowPollMs = resolveShadowProcessingPollMs;
export const resolveShadowProcessingPollIntervalMs = resolveShadowProcessingPollMs;

export function isShadowProcessingWorkerEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env[SHADOW_PROCESSING_ENV] === 'true' &&
    env[SHADOW_PROCESSING_WORKER_ENV] === 'true' &&
    env.NODE_ENV !== 'production'
  );
}

type ProcessPendingCapable = Pick<ShadowPaymentsService, 'processPending'>;

/**
 * Optional background processing for shadow payments.
 *
 * Starts only when CONFETTI_V2_LAGO_SHADOW_PROCESSING === "true" and
 * CONFETTI_V2_LAGO_SHADOW_WORKER === "true" and
 * NODE_ENV !== "production"; otherwise bootstrap is a no-op and the
 * admin-triggered `POST /api/admin/shadow-payments/process` endpoint
 * remains the only way to process pending rows. When enabled it runs
 * one tick immediately and then ticks via setInterval (unref'd so the
 * timer alone never keeps the process alive). A tick calls
 * ShadowPaymentsService.processPending(20); ticks never overlap an
 * in-flight tick, and errors are logged without crashing the process.
 * Shutdown clears the timer and awaits any in-flight tick.
 */
@Injectable()
export class ShadowProcessingWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ShadowProcessingWorker.name);
  private readonly shadowPayments: ProcessPendingCapable;
  private timer: NodeJS.Timeout | null = null;
  private tickRunning = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(shadowPayments: ShadowPaymentsService);
  constructor(inbox: WebhookInboxRepository, shadows: ShadowPaymentRepository);
  constructor(
    shadowPaymentsOrInbox: ProcessPendingCapable | WebhookInboxRepository,
    shadows?: ShadowPaymentRepository,
  ) {
    // Primary wiring passes the shared ShadowPaymentsService (built from
    // the same inbox/shadow repositories as the admin endpoint). The
    // two-repository form is tolerated for direct construction and
    // builds a service over those same repositories.
    const needsService =
      shadows !== undefined &&
      typeof (shadowPaymentsOrInbox as ProcessPendingCapable).processPending !== 'function';
    this.shadowPayments = needsService
      ? new ShadowPaymentsService(
          shadowPaymentsOrInbox as WebhookInboxRepository,
          shadows as ShadowPaymentRepository,
        )
      : (shadowPaymentsOrInbox as ProcessPendingCapable);
  }

  onApplicationBootstrap(): void {
    if (!isShadowProcessingWorkerEnabled()) return;
    if (this.timer) return;
    const pollMs = resolveShadowProcessingPollMs();
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, pollMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const inFlight = this.inFlightTick;
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // tick() already logs processing errors; shutdown must not throw.
      }
    }
  }

  /**
   * Runs a single processing tick, unless one is already in flight, in
   * which case the in-flight tick's promise is returned and no new
   * processPending call is made.
   */
  tick(): Promise<void> {
    if (this.tickRunning) {
      return this.inFlightTick ?? Promise.resolve();
    }
    this.tickRunning = true;
    // tickRunning stays true until this callback runs, so no newer tick
    // can replace inFlightTick before it is cleared here.
    const promise = this.runTick().finally(() => {
      this.tickRunning = false;
      this.inFlightTick = null;
    });
    this.inFlightTick = promise;
    return promise;
  }

  private async runTick(): Promise<void> {
    try {
      await this.shadowPayments.processPending(20);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `Shadow payment processing tick failed: ${message}${stack ? `\n${stack}` : ''}`,
        stack,
      );
    }
  }
}

export { ShadowProcessingWorker as ShadowPaymentsProcessingWorker };
