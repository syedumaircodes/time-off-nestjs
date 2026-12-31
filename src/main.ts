import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';

async function bootstrap() {
  // rawBody: true preserves the exact request bytes for HMAC verification.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  // Enforce DTO decorators, reject unknown properties, and coerce payloads
  // into DTO instances (including nested objects).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(3000);
}
bootstrap();
