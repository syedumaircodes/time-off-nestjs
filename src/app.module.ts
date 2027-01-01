import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { validateEnvironment } from './config/env.validation';

// Entities
import { LeaveBalance } from './entities/leave-balance.entity';
import { TimeOffRequest } from './entities/time-off-request.entity';
import { SyncLog } from './entities/sync-log.entity';

// Database configuration
import { buildTypeOrmOptions } from './database/database.config';

// Service & Controller
import { TimeOffService } from './time-off.service';
import { TimeOffController } from './time-off.controller';
import { WebhookNonceStore } from './webhook-nonce.store';
import { HealthController } from './health.controller';
import { CorrelationMiddleware } from './observability/correlation.middleware';
import { AuthGuard } from './auth/auth.guard';
import { RolesGuard } from './auth/roles.guard';

@Module({
  imports: [
    // 1. Validate and expose environment configuration globally. Missing or
    // invalid required values fail fast during application startup.
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),

    // 2. Database Connection Configuration
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => buildTypeOrmOptions(config),
    }),

    // 3. Register Repositories for Injection in TimeOffService
    TypeOrmModule.forFeature([LeaveBalance, TimeOffRequest, SyncLog]),

    // 4. Enable Task Scheduling (for the retry Cron job)
    ScheduleModule.forRoot(),

    // 5. Global rate limiting baseline (sensitive endpoints override below).
    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: 120,
      },
    ]),
  ],
  controllers: [TimeOffController, HealthController],
  providers: [
    TimeOffService,
    WebhookNonceStore,
    AuthGuard,
    RolesGuard,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }
}
