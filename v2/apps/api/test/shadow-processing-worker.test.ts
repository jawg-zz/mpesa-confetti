import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ShadowProcessingWorker,
  resolveShadowProcessingPollMs,
} from '../src/payments/shadow-processing.worker';
import type { ShadowPaymentsService } from '../src/payments/shadow-payments.service';

const WORKER_ENV = 'CONFETTI_V2_LAGO_SHADOW_WORKER';
const POLL_ENV = 'CONFETTI_V2_LAGO_SHADOW_POLL_MS';
// Shortest interval allowed by the 500..60000ms clamp; keeps tests fast
// while exercising the real timer path.
const SHORT_POLL_MS = '500';

const emptyResult = { claimed: 0, stored: 0, duplicates: 0, ignored: 0, errors: 0 };

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await delay(25);
  }
}

function snapshotEnv(): Record<string, string | undefined> {
  return {
    [WORKER_ENV]: process.env[WORKER_ENV],
    [POLL_ENV]: process.env[POLL_ENV],
    NODE_ENV: process.env.NODE_ENV,
  };
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function setWorkerEnv(worker: string | undefined, nodeEnv: string | undefined): void {
  if (worker === undefined) delete process.env[WORKER_ENV];
  else process.env[WORKER_ENV] = worker;
  process.env[POLL_ENV] = SHORT_POLL_MS;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
}

function mockService(
  impl: (limit: number) => Promise<unknown> = async () => emptyResult,
): { service: ShadowPaymentsService; calls: number[] } {
  const calls: number[] = [];
  const service = {
    processPending: (limit = 20) => {
      calls.push(limit);
      return impl(limit) as Promise<ReturnType<ShadowPaymentsService['processPending']> extends Promise<infer T> ? T : never>;
    },
  } as unknown as ShadowPaymentsService;
  return { service, calls };
}

describe('ShadowProcessingWorker poll interval', () => {
  it('defaults to 2000ms and clamps to 500..60000ms', () => {
    assert.equal(resolveShadowProcessingPollMs(undefined), 2000);
    assert.equal(resolveShadowProcessingPollMs(''), 2000);
    assert.equal(resolveShadowProcessingPollMs('not-a-number'), 2000);
    assert.equal(resolveShadowProcessingPollMs('2500'), 2500);
    assert.equal(resolveShadowProcessingPollMs('1'), 500);
    assert.equal(resolveShadowProcessingPollMs('499'), 500);
    assert.equal(resolveShadowProcessingPollMs('500'), 500);
    assert.equal(resolveShadowProcessingPollMs('60000'), 60000);
    assert.equal(resolveShadowProcessingPollMs('999999'), 60000);
  });
});

describe('ShadowProcessingWorker', () => {
  it('does nothing when the worker flag is off', async () => {
    const snapshot = snapshotEnv();
    const { service, calls } = mockService();
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv('false', 'development');
      worker.onApplicationBootstrap();
      // Wait past the shortest poll interval: a mistakenly started
      // worker would have ticked immediately and on interval by now.
      await delay(700);
      assert.equal(calls.length, 0);
      assert.deepEqual(calls, []);
    } finally {
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('does nothing when the worker flag is unset', async () => {
    const snapshot = snapshotEnv();
    const { service, calls } = mockService();
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv(undefined, 'development');
      worker.onApplicationBootstrap();
      await delay(700);
      assert.equal(calls.length, 0);
    } finally {
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('does nothing in production even when the worker flag is on', async () => {
    const snapshot = snapshotEnv();
    const { service, calls } = mockService();
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv('true', 'production');
      worker.onApplicationBootstrap();
      await delay(700);
      assert.equal(calls.length, 0);
    } finally {
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('runs immediately at bootstrap and then on the poll interval', async () => {
    const snapshot = snapshotEnv();
    const { service, calls } = mockService();
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv('true', 'development');
      worker.onApplicationBootstrap();
      // Immediate tick: processPending is invoked synchronously by the tick.
      assert.equal(calls.length, 1, 'bootstrap should run one tick immediately');
      assert.deepEqual(calls, [20]);
      await waitFor(() => calls.length >= 3);
      assert.ok(calls.every((limit) => limit === 20), 'every tick processes 20 rows');
    } finally {
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('never overlaps an in-flight tick', async () => {
    const snapshot = snapshotEnv();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { service, calls } = mockService(() => gate.then(() => emptyResult));
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv('true', 'development');
      worker.onApplicationBootstrap();
      assert.equal(calls.length, 1);
      // Direct ticks and interval ticks both see the in-flight tick.
      const inFlight = worker.tick();
      await delay(1200);
      assert.equal(calls.length, 1, 'interval ticks must not overlap the in-flight tick');
      release();
      await inFlight;
      // After the in-flight tick settles, processing can resume.
      await waitFor(() => calls.length >= 2);
    } finally {
      release();
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('destroy clears the timer and waits for an in-flight tick', async () => {
    const snapshot = snapshotEnv();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { service, calls } = mockService(() => gate.then(() => emptyResult));
    const worker = new ShadowProcessingWorker(service);
    try {
      setWorkerEnv('true', 'development');
      worker.onApplicationBootstrap();
      assert.equal(calls.length, 1);

      let destroyed = false;
      const destroyPromise = worker.onModuleDestroy().then(() => { destroyed = true; });
      await delay(100);
      assert.equal(destroyed, false, 'destroy should wait for the in-flight tick');

      release();
      await destroyPromise;
      assert.equal(destroyed, true);

      const settledCalls = calls.length;
      await delay(700);
      assert.equal(calls.length, settledCalls, 'no ticks should run after destroy');
    } finally {
      release();
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });

  it('logs errors without crashing and keeps ticking', async () => {
    const snapshot = snapshotEnv();
    const { service, calls } = mockService(async () => {
      throw new Error('transient processing failure');
    });
    const worker = new ShadowProcessingWorker(service);
    // Silence the expected Nest log output for this test only.
    (worker as unknown as { logger: { error: (msg: string) => void } }).logger = {
      error: () => undefined,
    };
    try {
      setWorkerEnv('true', 'development');
      worker.onApplicationBootstrap();
      await waitFor(() => calls.length >= 2);
      assert.ok(calls.length >= 2, 'worker should keep ticking after a failed tick');
    } finally {
      await worker.onModuleDestroy();
      restoreEnv(snapshot);
    }
  });
});
