import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import {
  Logger,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module';

async function bootstrap() {
  // rawBody: true preserves the exact request bytes for HMAC verification.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  const config = app.get(ConfigService);

  // Flush graceful shutdown lifecycle hooks on SIGTERM/SIGINT.
  app.enableShutdownHooks();

  // Standard HTTP security headers.
  app.use(helmet());

  // Explicit body-size limits (JSON and form payloads).
  const bodyLimit = config.get<string>('BODY_SIZE_LIMIT') ?? '100kb';
  app.useBodyParser('json', { limit: bodyLimit });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });

  // Explicit CORS allowlist from CORS_ORIGINS (comma-separated). When unset,
  // cross-origin browser requests are not permitted.
  const corsOrigins = (config.get<string>('CORS_ORIGINS') ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  if (corsOrigins.length > 0) {
    app.enableCors({
      origin: corsOrigins,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'x-hcm-signature',
        'x-hcm-timestamp',
        'x-hcm-nonce',
      ],
      credentials: false,
      maxAge: 600,
    });
  }

  // Versioned API under /api/v1.
  app.setGlobalPrefix('api');
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  // Enforce DTO decorators, reject unknown properties, and coerce payloads
  // into DTO instances (including nested objects).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const port = config.get<number>('PORT') ?? 3000;
  await app.listen(port);
  Logger.log(`Time-off service listening on port ${port}`, 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  const stack = error instanceof Error ? error.stack : String(error);
  Logger.error('Application bootstrap failed', stack, 'Bootstrap');
  process.exitCode = 1;
});
