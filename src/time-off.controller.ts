import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Headers,
  Logger,
  Query,
  Req,
  BadRequestException,
  UnauthorizedException,
  InternalServerErrorException,
  ForbiddenException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { TimeOffService } from './time-off.service';
import { CreateRequestDto } from './dto/create-request.dto';
import { BatchSyncDto } from './dto/batch-sync.dto';
import { AuthGuard } from './auth/auth.guard';
import { RolesGuard } from './auth/roles.guard';
import { Public, Roles } from './auth/auth.decorators';
import type { AuthenticatedRequest } from './auth/auth.types';
import { createHmac, timingSafeEqual } from 'crypto';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

@Controller()
@UseGuards(AuthGuard, RolesGuard)
export class TimeOffController {
  private readonly logger = new Logger(TimeOffController.name);

  // Maximum allowed clock skew / replay window for webhook timestamps (5 min).
  private static readonly WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;

  // Verified nonces -> expiry timestamp (ms). Prevents replay within the window.
  private readonly usedNonces = new Map<string, number>();

  constructor(
    private readonly timeOffService: TimeOffService,
    private readonly config: ConfigService,
  ) {}

  private parsePagination(limit?: string, offset?: string) {
    const parse = (
      value: string | undefined,
      name: string,
      min: number,
    ): number | undefined => {
      if (value === undefined || value === '') return undefined;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < min) {
        throw new BadRequestException(
          `Query parameter "${name}" must be an integer >= ${min}`,
        );
      }
      return parsed;
    };
    return {
      limit: parse(limit, 'limit', 1),
      offset: parse(offset, 'offset', 0),
    };
  }

  @Get('employees/:id/balances')
  async getBalances(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    this.assertEmployeeOwnership(req, id);
    const page = this.parsePagination(limit, offset);
    return await this.timeOffService.getEmployeeBalances(
      id,
      page.limit,
      page.offset,
    );
  }

  @Post('employees/:id/requests')
  async createRequest(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: CreateRequestDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    this.assertEmployeeOwnership(req, id);
    const requestId = idempotencyKey ?? dto.requestId;
    return await this.timeOffService.submitRequest(
      id,
      dto.locationId,
      dto.days,
      requestId,
    );
  }

  @Get('employees/:id/requests')
  async getRequests(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    this.assertEmployeeOwnership(req, id);
    const page = this.parsePagination(limit, offset);
    return await this.timeOffService.getEmployeeRequests(
      id,
      page.limit,
      page.offset,
    );
  }

  @Delete('employees/:id/requests/:requestId')
  async cancel(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
  ) {
    this.assertEmployeeOwnership(req, id);
    return await this.timeOffService.cancelRequest(requestId, id);
  }

  @Patch('requests/:id/approve')
  @Roles('manager', 'admin')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async approve(@Param('id') id: string) {
    return await this.timeOffService.approveRequest(id);
  }

  @Patch('requests/:id/reject')
  @Roles('manager', 'admin')
  async reject(@Param('id') id: string) {
    return await this.timeOffService.rejectRequest(id);
  }

  @Post('sync/employees/:id/locations/:locationId')
  @Roles('admin')
  async triggerManualSync(
    @Param('id') id: string,
    @Param('locationId') locationId: string,
  ) {
    return await this.timeOffService.manualSync(id, locationId);
  }

  @Post('webhooks/hcm/balances')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async syncBatch(
    @Req() req: RawBodyRequest<Request>,
    @Body() dto: BatchSyncDto,
    @Headers('x-hcm-signature') signature: string | undefined,
    @Headers('x-hcm-timestamp') timestamp: string | undefined,
    @Headers('x-hcm-nonce') nonce: string | undefined,
  ) {
    this.verifyWebhookSignature(req, signature, timestamp, nonce);

    await this.timeOffService.syncBatchBalances(dto.balances);
    return { status: 'success', updated: dto.balances.length };
  }

  /**
   * Employees may only act on their own records. Managers and admins may
   * access any employee's records.
   */
  private assertEmployeeOwnership(
    req: AuthenticatedRequest,
    employeeId: string,
  ): void {
    const user = req.user;
    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }
    if (user.role === 'employee' && user.employeeId !== employeeId) {
      throw new ForbiddenException(
        'You can only access your own employee records',
      );
    }
  }

  /**
   * Verifies a webhook signed over:
   *   `${timestamp}.${nonce}.${rawBody}`
   * using HMAC-SHA256 with the secret from HCM_WEBHOOK_SECRET.
   *
   * Headers:
   *   x-hcm-signature : hex HMAC-SHA256
   *   x-hcm-timestamp : Unix epoch (seconds or milliseconds)
   *   x-hcm-nonce     : unique value per request
   */
  private verifyWebhookSignature(
    req: RawBodyRequest<Request>,
    signature: string | undefined,
    timestamp: string | undefined,
    nonce: string | undefined,
  ): void {
    if (!signature || !timestamp || !nonce) {
      this.logger.warn('Webhook rejected: missing authentication headers');
      throw new UnauthorizedException('Missing webhook authentication headers');
    }

    if (nonce.length < 8 || nonce.length > 200) {
      throw new UnauthorizedException('Invalid webhook nonce');
    }

    const secret = this.config.get<string>('HCM_WEBHOOK_SECRET');
    if (!secret) {
      this.logger.error('HCM_WEBHOOK_SECRET is not configured');
      throw new InternalServerErrorException(
        'Webhook authentication is not configured',
      );
    }

    const rawBody = req.rawBody;
    if (!rawBody || rawBody.length === 0) {
      this.logger.warn('Webhook rejected: raw request body unavailable');
      throw new UnauthorizedException('Raw request body unavailable');
    }

    // Accept epoch seconds or milliseconds, normalize to milliseconds.
    const parsedTimestamp = Number(timestamp);
    if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
      throw new UnauthorizedException('Invalid webhook timestamp');
    }
    const timestampMs =
      parsedTimestamp < 1e12 ? parsedTimestamp * 1000 : parsedTimestamp;

    const now = Date.now();
    if (Math.abs(now - timestampMs) > TimeOffController.WEBHOOK_MAX_SKEW_MS) {
      this.logger.warn('Webhook rejected: timestamp outside allowed window');
      throw new UnauthorizedException('Webhook timestamp expired or invalid');
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${timestamp}.${nonce}.`, 'utf8'),
      rawBody,
    ]);
    const expected = createHmac('sha256', secret)
      .update(signedPayload)
      .digest();

    const provided = Buffer.from(signature, 'hex');
    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      this.logger.warn('Invalid HMAC signature received');
      throw new UnauthorizedException('Invalid webhook signature');
    }

    // Replay protection: purge expired nonces, then reject duplicates.
    for (const [key, expiresAt] of this.usedNonces) {
      if (expiresAt <= now) this.usedNonces.delete(key);
    }
    if (this.usedNonces.has(nonce)) {
      this.logger.warn('Webhook rejected: replayed nonce');
      throw new UnauthorizedException('Replayed webhook request');
    }
    this.usedNonces.set(nonce, now + TimeOffController.WEBHOOK_MAX_SKEW_MS);
  }
}
