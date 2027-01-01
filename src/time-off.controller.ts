import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Headers,
  Query,
  Req,
  BadRequestException,
  UnauthorizedException,
  InternalServerErrorException,
  ForbiddenException,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { TimeOffService } from './time-off.service';
import { WebhookNonceStore } from './webhook-nonce.store';
import { CreateRequestDto } from './dto/create-request.dto';
import { BatchSyncDto } from './dto/batch-sync.dto';
import { safeId } from './dto/safe-id.pipe';
import { AuthGuard } from './auth/auth.guard';
import { RolesGuard } from './auth/roles.guard';
import { Public, Roles } from './auth/auth.decorators';
import type { AuthenticatedRequest } from './auth/auth.types';
import { createHmac, timingSafeEqual } from 'crypto';
import { logStructured } from './observability/logger';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

@Controller()
@UseGuards(AuthGuard, RolesGuard)
export class TimeOffController {
  // Maximum allowed clock skew / replay window for webhook timestamps (5 min).
  private static readonly WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;

  constructor(
    private readonly timeOffService: TimeOffService,
    private readonly config: ConfigService,
    private readonly webhookNonces: WebhookNonceStore,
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
    @Param('id', safeId('id')) id: string,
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
    @Param('id', safeId('id')) id: string,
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
    @Param('id', safeId('id')) id: string,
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
    @Param('id', safeId('id')) id: string,
    @Param('requestId', safeId('requestId')) requestId: string,
  ) {
    this.assertEmployeeOwnership(req, id);
    return await this.timeOffService.cancelRequest(requestId, id);
  }

  @Patch('requests/:id/approve')
  @Roles('manager', 'admin')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async approve(@Param('id', safeId('id')) id: string) {
    return await this.timeOffService.approveRequest(id);
  }

  @Patch('requests/:id/reject')
  @Roles('manager', 'admin')
  async reject(@Param('id', safeId('id')) id: string) {
    return await this.timeOffService.rejectRequest(id);
  }

  @Post('sync/employees/:id/locations/:locationId')
  @Roles('admin')
  async triggerManualSync(
    @Param('id', safeId('id')) id: string,
    @Param('locationId', safeId('locationId')) locationId: string,
  ) {
    return await this.timeOffService.manualSync(id, locationId);
  }

  @Post('webhooks/hcm/balances')
  @HttpCode(200)
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async syncBatch(
    @Req() req: RawBodyRequest<Request>,
    @Body() dto: BatchSyncDto,
    @Headers('x-hcm-signature') signature: string | undefined,
    @Headers('x-hcm-timestamp') timestamp: string | undefined,
    @Headers('x-hcm-nonce') nonce: string | undefined,
  ) {
    await this.verifyWebhookSignature(req, signature, timestamp, nonce);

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
  private async verifyWebhookSignature(
    req: RawBodyRequest<Request>,
    signature: string | undefined,
    timestamp: string | undefined,
    nonce: string | undefined,
  ): Promise<void> {
    if (!signature || !timestamp || !nonce) {
      logStructured('warn', 'webhook_rejected', {
        reason: 'missing_authentication_headers',
      });
      throw new UnauthorizedException('Missing webhook authentication headers');
    }

    if (nonce.length < 8 || nonce.length > 200) {
      throw new UnauthorizedException('Invalid webhook nonce');
    }

    const secret = this.config.get<string>('HCM_WEBHOOK_SECRET');
    if (!secret) {
      logStructured('error', 'webhook_rejected', {
        reason: 'webhook_secret_not_configured',
      });
      throw new InternalServerErrorException(
        'Webhook authentication is not configured',
      );
    }

    const rawBody = req.rawBody;
    if (!rawBody || rawBody.length === 0) {
      logStructured('warn', 'webhook_rejected', {
        reason: 'raw_body_unavailable',
      });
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
      logStructured('warn', 'webhook_rejected', {
        reason: 'timestamp_outside_window',
      });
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
      logStructured('warn', 'webhook_rejected', {
        reason: 'invalid_hmac_signature',
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }

    // Replay protection against a shared store: forget nonces whose replay
    // window has closed, then reject duplicates already claimed by any
    // instance (or before a restart) within the window.
    await this.webhookNonces.sweepExpired(now);
    const claimed = await this.webhookNonces.claim(
      nonce,
      now + TimeOffController.WEBHOOK_MAX_SKEW_MS,
    );
    if (!claimed) {
      logStructured('warn', 'webhook_rejected', {
        reason: 'replayed_nonce',
      });
      throw new UnauthorizedException('Replayed webhook request');
    }
  }
}
