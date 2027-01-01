import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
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
  ],
  controllers: [TimeOffController],
  providers: [TimeOffService, AuthGuard, RolesGuard],
})
export class AppModule {}
