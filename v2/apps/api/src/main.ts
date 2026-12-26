import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './module';
import { validateReadTokenConfig } from './auth/read-access.guard';
import { validateTrustedProxyConfig } from './auth/trusted-proxy';

async function bootstrap() {
  // Fail startup on a weak/shared read token; unset remains open access.
  validateReadTokenConfig();
  // Fail startup on a malformed trusted-proxy hop count.
  validateTrustedProxyConfig();
  if (process.env.NODE_ENV === 'production') throw new Error('Confetti v2 foundation is development-only; production startup is intentionally disabled.');
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'], rawBody: true });
  app.setGlobalPrefix('api');
  // Development server is loopback-only by default. Explicit opt-in is required to bind wider.
  const host = process.env.CONFETTI_BIND_HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && process.env.CONFETTI_ALLOW_EXTERNAL_BIND !== 'true') {
    throw new Error('External bind requires CONFETTI_ALLOW_EXTERNAL_BIND=true');
  }
  const port = Number(process.env.PORT || 4101);
  app.enableShutdownHooks();
  await app.listen(port, host);
  console.log(`Confetti v2 API listening at http://${host}:${port}/api/health`);
}
bootstrap().catch((error: unknown) => { console.error('API startup failed:', error); process.exitCode = 1; });
