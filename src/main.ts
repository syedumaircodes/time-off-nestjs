import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';

async function bootstrap() {
  // rawBody: true preserves the exact request bytes for HMAC verification.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  // This line enables the @IsString, @Min, etc. decorators in DTOs
  app.useGlobalPipes(new ValidationPipe());
  await app.listen(3000);
}
bootstrap();
