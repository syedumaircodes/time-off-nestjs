import {
  Controller,
  Get,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import { Public } from './auth/auth.decorators';
import { logStructured, serializeError } from './observability/logger';

@Controller('health')
@Public()
@SkipThrottle()
export class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  @Get()
  async check() {
    const timestamp = new Date().toISOString();
    try {
      await this.dataSource.query('SELECT 1');
      return {
        status: 'ok',
        database: 'up',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp,
      };
    } catch (error) {
      logStructured('error', 'health_check_failed', {
        component: 'database',
        ...serializeError(error),
      });
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'down',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp,
      });
    }
  }
}
