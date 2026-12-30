import { ServiceUnavailableException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { Client, type Pool } from 'pg';
import { authenticate, type Actor } from './store';
import { payments } from './reporting';

interface Stream { scope: string; account: string; refresh(): void; close(): void }

// One independent connection per enabled API instance. Never hold a pool
// checkout for LISTEN: the parent module may drain the pool before our hook.
export class OperationsStreams implements OnModuleInit, OnModuleDestroy {
  private readonly streams = new Set<Stream>();
  private listener?: Client;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  constructor(private readonly pool: Pool) {}

  async onModuleInit() { await this.listen(); }
  private async listen() {
    if (this.stopped) return;
    const client = new Client(this.pool.options);
    this.listener = client;
    const disconnect = () => {
      if (this.listener !== client) return;
      this.listener = undefined;
      void client.end().catch(() => {});
      if (!this.stopped) this.retry = setTimeout(() => void this.listen(),3000).unref();
    };
    client.on('error',disconnect);
    client.once('end',disconnect);
    client.on('notification',({channel,payload}) => {
      if (this.listener !== client || channel !== 'confetti_ops') return;
      for (const stream of this.streams) {
        if (payload === stream.account || payload === stream.scope) stream.refresh();
      }
    });
    try {
      await client.connect();
      await client.query('LISTEN confetti_ops');
      // Recover missed invalidations. Identical results produce no SSE frame.
      for (const stream of this.streams) stream.refresh();
    } catch { disconnect(); }
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.retry);
    for (const stream of this.streams) stream.close();
    const listener = this.listener;
    this.listener = undefined;
    await listener?.end();
  }

  open(actor: Actor, hash: Buffer, res: ServerResponse) {
    if (this.stopped || this.streams.size >= 100) throw new ServiceUnavailableException();
    res.setHeader('Content-Type','text/event-stream');
    res.setHeader('X-Accel-Buffering','no');
    let busy = false, dirty = false, periodic = false, last = '';
    const stream: Stream = {
      scope: actor.role === 'owner' ? 'owner' : actor.business!, account:`account:${actor.id}`,
      refresh: () => void refresh(false),
      close: () => {
        if (!this.streams.delete(stream)) return;
        clearInterval(timer);
        if (!res.destroyed) res.end();
      },
    };
    const refresh = async (fallback: boolean) => {
      periodic ||= fallback;
      dirty = true;
      if (busy) return;
      busy = true;
      try {
        // Coalesce bursts, but never lose a commit that arrives mid-query.
        while (dirty && this.streams.has(stream)) {
          dirty = false;
          const rows = await payments(this.pool,actor,{});
          const current = await authenticate(this.pool,hash);
          if (current.id !== actor.id || current.role !== actor.role || current.business !== actor.business) return stream.close();
          if (dirty || !this.streams.has(stream)) continue;
          const data = JSON.stringify(rows);
          if ((periodic || data !== last) && !res.write(`data: ${data}\n\n`)) return stream.close();
          last = data;
          periodic = false;
        }
      } catch { stream.close(); }
      finally { busy = false; }
    };
    const timer = setInterval(() => void refresh(true),5000);
    this.streams.add(stream);
    res.once('close',stream.close);
    res.flushHeaders();
    stream.refresh();
  }
}
