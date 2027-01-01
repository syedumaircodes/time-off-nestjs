import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  BadGatewayException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { LeaveBalance } from './entities/leave-balance.entity';
import {
  TimeOffRequest,
  RequestStatus,
} from './entities/time-off-request.entity';
import { SyncLog } from './entities/sync-log.entity';
import { Cron, CronExpression } from '@nestjs/schedule';
import { logStructured, serializeError } from './observability/logger';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import * as http from 'http';
import * as https from 'https';

const HCM_MAX_ATTEMPTS = 3;
const HCM_RETRY_BASE_DELAY_MS = 150;
const OPTIMISTIC_RETRY_BASE_DELAY_MS = 20;
const OPTIMISTIC_RETRY_MAX_DELAY_MS = 500;

/**
 * Exponential backoff with jitter for optimistic-lock retries. Jitter spreads
 * out concurrent retries so they do not collide again in lockstep.
 */
function optimisticRetryDelayMs(attempt: number): number {
  const cap = Math.min(
    OPTIMISTIC_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    OPTIMISTIC_RETRY_MAX_DELAY_MS,
  );
  const min = cap / 2;
  return Math.round(min + Math.random() * (cap - min));
}

class VersionMismatchError extends Error {
  constructor() {
    super('VERSION_MISMATCH');
    this.name = 'VersionMismatchError';
  }
}

/**
 * Validate an HCM balance payload. Returns the balance in days only when it is
 * a non-negative multiple of half a day; otherwise returns undefined.
 */
function parseHcmBalance(data: unknown): number | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const raw = (data as { balance?: unknown }).balance;
  if (
    typeof raw !== 'number' &&
    !(typeof raw === 'string' && raw.trim() !== '')
  ) {
    return undefined;
  }
  const balance = Number(raw);
  if (
    !Number.isFinite(balance) ||
    balance < 0 ||
    !Number.isInteger(balance * 2)
  ) {
    return undefined;
  }
  return balance;
}

@Injectable()
export class TimeOffService {
  private readonly HCM_URL: string;
  private static readonly HCM_CRON_MAX_RETRIES = 5;
  private static readonly HCM_CRON_BATCH_SIZE = 100;
  private static readonly HCM_RETRY_BASE_DELAY_MS = 60_000;
  private static readonly HCM_RETRY_MAX_DELAY_MS = 30 * 60_000;
  private static readonly HCM_CLAIM_LEASE_MS = 5 * 60_000;
  private static readonly PROCESSING_STALE_MS = 5 * 60_000;
  private readonly hcmClient: AxiosInstance;
  // SQLite has a single connection, so concurrent transactions cannot overlap.
  private submitQueue: Promise<void> = Promise.resolve();

  /**
   * Retry only genuinely transient failures: timeouts/network errors, 429, 5xx.
   * Definitive 4xx responses are never retried and must not be treated as
   * "HCM down".
   */
  private isTransientHcmError(error: unknown): boolean {
    const err = error as {
      isAxiosError?: boolean;
      response?: { status?: number };
    };
    if (!err?.isAxiosError) return false;
    const status = err.response?.status;
    if (status === undefined) return true;
    return status === 429 || status >= 500;
  }

  private async withHcmRetry<T>(
    request: () => Promise<T>,
    context: Record<string, unknown> = {},
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= HCM_MAX_ATTEMPTS; attempt++) {
      try {
        return await request();
      } catch (error) {
        lastError = error;
        const transient = this.isTransientHcmError(error);
        const httpStatus = (error as { response?: { status?: number } })
          ?.response?.status;
        const willRetry = transient && attempt < HCM_MAX_ATTEMPTS;
        logStructured(willRetry ? 'warn' : 'error', 'hcm_request_failed', {
          ...context,
          attempt,
          maxAttempts: HCM_MAX_ATTEMPTS,
          transient,
          httpStatus,
          willRetry,
          ...serializeError(error),
        });
        if (!willRetry) {
          throw error;
        }
        const delay = HCM_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  constructor(
    @InjectRepository(LeaveBalance)
    private balanceRepo: Repository<LeaveBalance>,
    @InjectRepository(TimeOffRequest)
    private requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(SyncLog)
    private syncLogRepo: Repository<SyncLog>,
    private dataSource: DataSource,
    private readonly config: ConfigService,
  ) {
    const hcmUrl = this.config.get<string>('HCM_BASE_URL');
    if (!hcmUrl) {
      throw new Error('HCM_BASE_URL is not configured');
    }
    this.HCM_URL = hcmUrl;
    const connectTimeout =
      this.config.get<number>('HCM_CONNECT_TIMEOUT_MS') ?? 500;
    const readTimeout = this.config.get<number>('HCM_READ_TIMEOUT_MS') ?? 1000;
    this.hcmClient = axios.create({
      baseURL: this.HCM_URL,
      timeout: readTimeout,
      httpAgent: new http.Agent({ timeout: connectTimeout }),
      httpsAgent: new https.Agent({ timeout: connectTimeout }),
    });
  }

  private async runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.submitQueue;
    let release: () => void = () => {};
    this.submitQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  /**
   * Central balance mutation: transactional, version-checked write that keeps
   * reservedDays within [0, availableDays].
   */
  private async updateBalanceVersioned(
    manager: EntityManager,
    balance: LeaveBalance,
    changes: {
      availableDays?: number;
      reservedDays?: number;
      lastSyncedAt?: Date;
    },
  ): Promise<LeaveBalance> {
    const balanceRepo = manager.getRepository(LeaveBalance);
    const availableDays = Math.max(
      0,
      changes.availableDays ?? balance.availableDays,
    );
    const rawReserved = Math.max(
      0,
      changes.reservedDays ?? balance.reservedDays,
    );
    const reservedDays = Math.min(rawReserved, availableDays);

    const values: Partial<LeaveBalance> = { availableDays, reservedDays };
    if (changes.lastSyncedAt !== undefined) {
      values.lastSyncedAt = changes.lastSyncedAt;
    }

    const result = await balanceRepo.update(
      { id: balance.id, version: balance.version },
      values,
    );
    if (!result.affected) {
      throw new VersionMismatchError();
    }
    return await balanceRepo.findOneOrFail({ where: { id: balance.id } });
  }

  /**
   * TRD 3.1 & 4.3: Concurrency Control via Manual Optimistic Locking
   */
  private isUniqueConstraintError(error: unknown): boolean {
    const err = error as {
      code?: string;
      message?: string;
      driverError?: { code?: string; message?: string };
    };
    const code = err?.driverError?.code ?? err?.code ?? '';
    const message = err?.driverError?.message ?? err?.message ?? '';
    return (
      code === 'SQLITE_CONSTRAINT' ||
      code === '23505' ||
      /UNIQUE constraint failed/i.test(message)
    );
  }

  async submitRequest(
    employeeId: string,
    locationId: string,
    days: number,
    requestId?: string,
  ) {
    if (requestId !== undefined) {
      if (
        typeof requestId !== 'string' ||
        requestId.trim().length === 0 ||
        requestId.length > 128
      ) {
        throw new BadRequestException('Invalid idempotency key');
      }
    }

    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      try {
        return await this.runExclusive(() =>
          this.dataSource.transaction(async (manager) => {
            const balanceRepo = manager.getRepository(LeaveBalance);
            const requestRepo = manager.getRepository(TimeOffRequest);

            // Idempotency check inside the serialized transaction so
            // concurrent duplicates see the committed record.
            if (requestId) {
              const existing = await requestRepo.findOne({
                where: { id: requestId },
              });
              if (existing) {
                if (
                  existing.employeeId === employeeId &&
                  existing.locationId === locationId
                ) {
                  return existing;
                }
                throw new ConflictException(
                  'Idempotency key already used for another request',
                );
              }
            }

            // 1. Fetch fresh balance
            let balance = await balanceRepo.findOne({
              where: { employeeId, locationId },
            });

            if (!balance) {
              try {
                balance = await balanceRepo.save(
                  balanceRepo.create({
                    employeeId,
                    locationId,
                    availableDays: 0,
                    reservedDays: 0,
                  }),
                );
              } catch (e) {
                logStructured('warn', 'balance_creation_race', {
                  employeeId,
                  locationId,
                  ...serializeError(e),
                });
                balance = await balanceRepo.findOne({
                  where: { employeeId, locationId },
                });
                if (!balance) throw e;
              }
            }

            // 2. Local Validation (Layer 1)
            const effectiveBalance =
              balance.availableDays - balance.reservedDays;
            if (effectiveBalance < days) {
              throw new BadRequestException('Insufficient balance');
            }

            // 3. ATOMIC UPDATE with Version Check
            // This ensures that if another request changed the version, affected will be 0
            await this.updateBalanceVersioned(manager, balance, {
              reservedDays: balance.reservedDays + days,
            });

            // 4. Create Request record (same transaction — rolls back the
            //    reserved days update if this insert fails)
            const request = requestRepo.create({
              id: requestId,
              employeeId,
              locationId,
              daysRequested: days,
              status: RequestStatus.PENDING,
            });

            return await requestRepo.save(request);
          }),
        );
      } catch (error) {
        // Only optimistic-lock conflicts are retryable; the transaction has
        // already rolled back the balance update before we get here.
        if (error instanceof VersionMismatchError) {
          attempt++;
          logStructured('warn', 'submit_request_version_conflict', {
            employeeId,
            locationId,
            requestId,
            attempt,
            maxRetries,
          });
          // Back off with jitter so concurrent retries do not re-collide.
          await new Promise((resolve) =>
            setTimeout(resolve, optimisticRetryDelayMs(attempt)),
          );
          continue;
        }
        // Another process may have inserted the same idempotency key between
        // our check and insert; resolve from the committed record.
        if (requestId && this.isUniqueConstraintError(error)) {
          const existing = await this.requestRepo.findOne({
            where: { id: requestId },
          });
          if (existing) {
            if (
              existing.employeeId === employeeId &&
              existing.locationId === locationId
            ) {
              return existing;
            }
            throw new ConflictException(
              'Idempotency key already used for another request',
            );
          }
        }
        if (
          !(error instanceof BadRequestException) &&
          !(error instanceof ConflictException)
        ) {
          logStructured('error', 'submit_request_failed', {
            employeeId,
            locationId,
            requestId,
            attempt,
            maxRetries,
            ...serializeError(error),
          });
        }
        throw error;
      }
    }
    logStructured('warn', 'submit_request_contention_exhausted', {
      employeeId,
      locationId,
      requestId,
      maxRetries,
    });
    throw new ConflictException(
      'High contention on balance. Please try again.',
    );
  }

  /**
   * Atomically claim a PENDING request so only one approval can proceed.
   * Missing requests return 404; requests in any other state return 409.
   */
  private async claimPendingRequest(requestId: string) {
    return this.runExclusive(() =>
      this.dataSource.transaction(async (manager) => {
        const requestRepo = manager.getRepository(TimeOffRequest);
        const result = await requestRepo.update(
          { id: requestId, status: RequestStatus.PENDING },
          { status: RequestStatus.PROCESSING },
        );
        if (!result.affected) {
          const existing = await requestRepo.findOne({
            where: { id: requestId },
          });
          if (!existing) {
            throw new NotFoundException('Request not found');
          }
          throw new ConflictException(
            `Request is not pending (current status: ${existing.status})`,
          );
        }
        return await requestRepo.findOneOrFail({ where: { id: requestId } });
      }),
    );
  }

  /**
   * Persist the terminal approval state and balance movement in one
   * transaction (local side of the outbox pattern).
   */
  private async finalizeApproval(
    requestId: string,
    outcome: {
      status: RequestStatus;
      hcmFiled?: boolean;
      failureReason?: string;
      releaseReserved?: boolean;
    },
  ) {
    return this.runExclusive(() =>
      this.dataSource.transaction(async (manager) => {
        const requestRepo = manager.getRepository(TimeOffRequest);
        const balanceRepo = manager.getRepository(LeaveBalance);

        const request = await requestRepo.findOne({
          where: { id: requestId },
        });
        if (!request) throw new NotFoundException('Request not found');

        const balance = await balanceRepo.findOne({
          where: {
            employeeId: request.employeeId,
            locationId: request.locationId,
          },
        });
        if (!balance) throw new NotFoundException('Balance not found');

        if (outcome.status === RequestStatus.APPROVED) {
          await this.updateBalanceVersioned(manager, balance, {
            availableDays: balance.availableDays - request.daysRequested,
            reservedDays: balance.reservedDays - request.daysRequested,
          });
        } else if (outcome.releaseReserved) {
          await this.updateBalanceVersioned(manager, balance, {
            reservedDays: balance.reservedDays - request.daysRequested,
          });
        }

        request.status = outcome.status;
        if (outcome.hcmFiled !== undefined) {
          request.hcmFiled = outcome.hcmFiled;
        }
        if (outcome.hcmFiled === true) {
          request.nextRetryAt = null;
        }
        if (outcome.failureReason !== undefined) {
          request.failureReason = outcome.failureReason;
        }

        return await requestRepo.save(request);
      }),
    );
  }

  /**
   * TRD 4.4: Approval with Defensive re-verification
   */
  async approveRequest(requestId: string) {
    // Atomically claim PENDING -> PROCESSING. Only one caller wins.
    const request = await this.claimPendingRequest(requestId);

    // LAYER 2: real-time HCM balance check
    let hcmRes: AxiosResponse<unknown>;
    try {
      hcmRes = await this.withHcmRetry(
        () =>
          this.hcmClient.get<unknown>(
            `/balances/${request.employeeId}/${request.locationId}`,
          ),
        {
          operation: 'approve_balance_check',
          requestId,
          employeeId: request.employeeId,
          locationId: request.locationId,
        },
      );
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 429
      ) {
        const failureReason =
          status === 400
            ? 'HCM_BALANCE_CHECK_REJECTED'
            : `HCM_BALANCE_CHECK_REJECTED_${status}`;
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason,
          releaseReserved: true,
        });
        throw new BadGatewayException(`HCM rejected balance check (${status})`);
      }
      if (!this.isTransientHcmError(error)) {
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason: 'HCM_BALANCE_CHECK_ERROR',
          releaseReserved: true,
        });
        throw new BadGatewayException('HCM balance check failed');
      }
      // HCM unavailable (transient failure after retries): optimistically
      // approve, cron will file idempotently.
      logStructured('warn', 'hcm_down_optimistic_approval', {
        operation: 'approve_balance_check',
        requestId,
        employeeId: request.employeeId,
        locationId: request.locationId,
      });
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: false,
      });
    }

    const hcmBalance = parseHcmBalance(hcmRes.data);
    if (hcmBalance === undefined) {
      await this.finalizeApproval(requestId, {
        status: RequestStatus.FAILED,
        hcmFiled: false,
        failureReason: 'HCM_BALANCE_CHECK_INVALID',
        releaseReserved: true,
      });
      throw new BadGatewayException('HCM returned an invalid balance');
    }
    if (hcmBalance < request.daysRequested) {
      await this.finalizeApproval(requestId, {
        status: RequestStatus.FAILED,
        hcmFiled: false,
        failureReason: 'HCM_BALANCE_INSUFFICIENT_AT_APPROVAL',
        releaseReserved: true,
      });
      throw new BadRequestException(
        'Approval blocked: HCM balance insufficient',
      );
    }

    // LAYER 3: File to HCM with a stable idempotency key (the request id).
    try {
      await this.withHcmRetry(
        () =>
          this.hcmClient.post(
            `/time-off`,
            {
              requestId: request.id,
              employeeId: request.employeeId,
              locationId: request.locationId,
              days: request.daysRequested,
            },
            { headers: { 'Idempotency-Key': request.id } },
          ),
        {
          operation: 'approve_file_time_off',
          requestId,
          employeeId: request.employeeId,
          locationId: request.locationId,
        },
      );
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: true,
      });
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 429
      ) {
        const failureReason =
          status === 400 ? 'HCM_REJECTED_400' : `HCM_REJECTED_${status}`;
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason,
          releaseReserved: true,
        });
        throw new BadGatewayException(`HCM rejected request (${status})`);
      }
      if (!this.isTransientHcmError(error)) {
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason: 'HCM_REQUEST_ERROR',
          releaseReserved: true,
        });
        throw new BadGatewayException('HCM request failed');
      }

      // TRD 4.6 Resilience: local approval, cron retries with same key.
      logStructured('warn', 'hcm_down_optimistic_approval', {
        operation: 'approve_file_time_off',
        requestId,
        employeeId: request.employeeId,
        locationId: request.locationId,
      });
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: false,
      });
    }
  }

  private balanceKey(employeeId: string, locationId: string): string {
    return `${employeeId}\u0000${locationId}`;
  }

  /**
   * TRD 4.5 & 7.3: Selective Failure Logic (batched).
   *
   * Fetches all affected balances and PENDING requests in bulk, applies all
   * balance/request updates inside a single transaction, and writes sync logs
   * in one batch instead of doing per-item/per-request round trips.
   */
  async syncBatchBalances(
    balances: { employeeId: string; locationId: string; balance: number }[],
  ) {
    await this.syncBalances(balances, 'BATCH');
  }

  private async syncBalances(
    balances: { employeeId: string; locationId: string; balance: number }[],
    syncType: 'BATCH' | 'REALTIME',
    options: { throwOnError?: boolean; touchLastSyncedAt?: boolean } = {},
  ): Promise<LeaveBalance[]> {
    if (balances.length === 0) return [];

    // Collapse duplicate employee/location pairs to the last occurrence.
    const latestByKey = new Map<
      string,
      { employeeId: string; locationId: string; balance: number }
    >();
    for (const item of balances) {
      latestByKey.set(this.balanceKey(item.employeeId, item.locationId), item);
    }
    const items = [...latestByKey.values()];
    const employeeIds = [...new Set(items.map((i) => i.employeeId))];
    const locationIds = [...new Set(items.map((i) => i.locationId))];

    const maxAttempts = 5;
    let attempt = 0;

    while (attempt < maxAttempts) {
      try {
        const updatedBalances = await this.runExclusive(() =>
          this.dataSource.transaction(async (manager) => {
            const balanceRepo = manager.getRepository(LeaveBalance);
            const requestRepo = manager.getRepository(TimeOffRequest);

            // Bulk fetch existing balances for all requested pairs.
            const existingBalances = await balanceRepo.find({
              where: {
                employeeId: In(employeeIds),
                locationId: In(locationIds),
              },
            });
            const balanceByKey = new Map(
              existingBalances.map((b) => [
                this.balanceKey(b.employeeId, b.locationId),
                b,
              ]),
            );

            // Bulk fetch all PENDING requests for the affected pairs.
            const pendingRequests = await requestRepo.find({
              where: {
                employeeId: In(employeeIds),
                locationId: In(locationIds),
                status: RequestStatus.PENDING,
              },
              order: { createdAt: 'ASC' }, // Oldest requests get priority
            });
            const pendingsByKey = new Map<string, TimeOffRequest[]>();
            for (const req of pendingRequests) {
              const key = this.balanceKey(req.employeeId, req.locationId);
              if (!latestByKey.has(key)) continue;
              const list = pendingsByKey.get(key);
              if (list) list.push(req);
              else pendingsByKey.set(key, [req]);
            }

            // Insert any missing balances in one batch.
            const newBalances = items
              .filter(
                (item) =>
                  !balanceByKey.has(
                    this.balanceKey(item.employeeId, item.locationId),
                  ),
              )
              .map((item) =>
                balanceRepo.create({
                  employeeId: item.employeeId,
                  locationId: item.locationId,
                  availableDays: Math.max(0, item.balance),
                  reservedDays: 0,
                }),
              );
            if (newBalances.length > 0) {
              const saved = await balanceRepo.save(newBalances);
              for (const balance of saved) {
                balanceByKey.set(
                  this.balanceKey(balance.employeeId, balance.locationId),
                  balance,
                );
              }
            }

            // Evaluate selective failures per pair without writing yet.
            const states = items.map((item) => {
              const key = this.balanceKey(item.employeeId, item.locationId);
              const balance = balanceByKey.get(key);
              const pendings = pendingsByKey.get(key) ?? [];
              const available = Math.max(0, item.balance);
              let trackedAvailable = available;
              const failed: TimeOffRequest[] = [];
              for (const req of pendings) {
                if (req.daysRequested <= trackedAvailable) {
                  trackedAvailable -= req.daysRequested;
                } else {
                  failed.push(req);
                }
              }
              return { item, balance, available, failed };
            });

            const allFailedIds = [
              ...new Set(states.flatMap((s) => s.failed.map((r) => r.id))),
            ];

            // Batch fail all breaching requests in one conditional update.
            let appliedFailedIds = new Set<string>();
            if (allFailedIds.length > 0) {
              const result = await requestRepo.update(
                {
                  id: In(allFailedIds),
                  status: RequestStatus.PENDING,
                },
                {
                  status: RequestStatus.FAILED,
                  failureReason: 'BALANCE_REDUCED_BY_HCM',
                },
              );
              if (result.affected === allFailedIds.length) {
                appliedFailedIds = new Set(allFailedIds);
              } else {
                // Some rows changed concurrently; resolve which rows this
                // update actually transitioned.
                const transitioned = await requestRepo.find({
                  where: {
                    id: In(allFailedIds),
                    status: RequestStatus.FAILED,
                    failureReason: 'BALANCE_REDUCED_BY_HCM',
                  },
                  select: { id: true },
                });
                appliedFailedIds = new Set(transitioned.map((r) => r.id));
              }
            }

            // One versioned balance write per affected balance (never per
            // failed request).
            const updatedBalances: LeaveBalance[] = [];
            for (const state of states) {
              if (!state.balance) continue;
              const releasedDays = state.failed
                .filter((r) => appliedFailedIds.has(r.id))
                .reduce((sum, r) => sum + r.daysRequested, 0);
              const reservedDays = Math.max(
                0,
                state.balance.reservedDays - releasedDays,
              );
              const updated = await this.updateBalanceVersioned(
                manager,
                state.balance,
                {
                  availableDays: state.available,
                  reservedDays,
                  ...(options.touchLastSyncedAt
                    ? { lastSyncedAt: new Date() }
                    : {}),
                },
              );
              updatedBalances.push(updated);
            }
            return updatedBalances;
          }),
        );

        // One batched sync-log write after the transaction commits.
        await this.syncLogRepo.save(
          balances.map((item) =>
            this.syncLogRepo.create({
              syncType,
              employeeId: item.employeeId,
              status: 'SUCCESS',
              details: `locationId=${item.locationId}; balance=${Math.max(
                0,
                item.balance,
              )}`,
            }),
          ),
        );
        return updatedBalances;
      } catch (error) {
        if (
          (error instanceof VersionMismatchError ||
            this.isUniqueConstraintError(error)) &&
          attempt < maxAttempts - 1
        ) {
          attempt++;
          logStructured('warn', 'balance_sync_conflict_retry', {
            syncType,
            attempt,
            maxAttempts,
            itemCount: balances.length,
            ...serializeError(error),
          });
          await new Promise((resolve) =>
            setTimeout(resolve, optimisticRetryDelayMs(attempt)),
          );
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        for (const item of balances) {
          logStructured('error', 'balance_sync_failed', {
            syncType,
            employeeId: item.employeeId,
            locationId: item.locationId,
            attempt,
            maxAttempts,
            ...serializeError(error),
          });
        }
        await this.syncLogRepo.save(
          balances.map((item) =>
            this.syncLogRepo.create({
              syncType,
              employeeId: item.employeeId,
              status: 'FAILURE',
              details: `locationId=${item.locationId}; error=${message}`.slice(
                0,
                500,
              ),
            }),
          ),
        );
        if (options.throwOnError) {
          throw error;
        }
        return [];
      }
    }
    return [];
  }

  private hcmRetryDelayMs(retryCount: number): number {
    return Math.min(
      TimeOffService.HCM_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryCount - 1),
      TimeOffService.HCM_RETRY_MAX_DELAY_MS,
    );
  }

  private definitiveHcmStatus(error: unknown): number | undefined {
    const status = (error as { response?: { status?: number } })?.response
      ?.status;
    if (
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      status !== 429
    ) {
      return status;
    }
    return undefined;
  }

  /**
   * Atomically lease eligible APPROVED/unfiled requests to this worker.
   * The conditional UPDATE ensures overlapping cron runs or multiple
   * instances cannot file the same request concurrently.
   */
  private async claimUnfiledForRetry(now: number): Promise<TimeOffRequest[]> {
    const leaseUntil = now + TimeOffService.HCM_CLAIM_LEASE_MS;
    const candidates = await this.requestRepo
      .createQueryBuilder('r')
      .where('r.status = :status', { status: RequestStatus.APPROVED })
      .andWhere('r.hcmFiled = :filed', { filed: false })
      .andWhere('r.hcmRetryCount < :max', {
        max: TimeOffService.HCM_CRON_MAX_RETRIES,
      })
      .andWhere('(r.nextRetryAt IS NULL OR r.nextRetryAt <= :now)', { now })
      .orderBy('r.createdAt', 'ASC')
      .take(TimeOffService.HCM_CRON_BATCH_SIZE)
      .getMany();

    const claimed: TimeOffRequest[] = [];
    for (const candidate of candidates) {
      const result = await this.requestRepo
        .createQueryBuilder()
        .update(TimeOffRequest)
        .set({ nextRetryAt: leaseUntil })
        .where('id = :id', { id: candidate.id })
        .andWhere('status = :status', { status: RequestStatus.APPROVED })
        .andWhere('hcmFiled = :filed', { filed: false })
        .andWhere('(nextRetryAt IS NULL OR nextRetryAt <= :now)', { now })
        .execute();
      if (result.affected) {
        candidate.nextRetryAt = leaseUntil;
        claimed.push(candidate);
      }
    }
    return claimed;
  }

  /**
   * Atomically lease stale PROCESSING requests (e.g. process crash mid-approval).
   */
  private async claimStaleProcessing(now: number): Promise<TimeOffRequest[]> {
    const leaseUntil = now + TimeOffService.HCM_CLAIM_LEASE_MS;
    const staleBefore = now - TimeOffService.PROCESSING_STALE_MS;
    const candidates = await this.requestRepo
      .createQueryBuilder('r')
      .where('r.status = :status', { status: RequestStatus.PROCESSING })
      .andWhere('r.hcmRetryCount < :max', {
        max: TimeOffService.HCM_CRON_MAX_RETRIES,
      })
      .andWhere('(r.nextRetryAt IS NULL OR r.nextRetryAt <= :now)', { now })
      .orderBy('r.createdAt', 'ASC')
      .take(TimeOffService.HCM_CRON_BATCH_SIZE)
      .getMany();

    const claimed: TimeOffRequest[] = [];
    for (const candidate of candidates) {
      if (new Date(candidate.updatedAt).getTime() > staleBefore) continue;
      const result = await this.requestRepo
        .createQueryBuilder()
        .update(TimeOffRequest)
        .set({ nextRetryAt: leaseUntil })
        .where('id = :id', { id: candidate.id })
        .andWhere('status = :status', { status: RequestStatus.PROCESSING })
        .andWhere('(nextRetryAt IS NULL OR nextRetryAt <= :now)', { now })
        .execute();
      if (result.affected) {
        candidate.nextRetryAt = leaseUntil;
        claimed.push(candidate);
      }
    }
    return claimed;
  }

  private async recordHcmFilingFailure(
    req: TimeOffRequest,
    error: unknown,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const definitiveStatus = this.definitiveHcmStatus(error);
    if (definitiveStatus !== undefined) {
      await this.requestRepo.update(
        { id: req.id },
        {
          status: RequestStatus.DEAD_LETTER,
          hcmFiled: false,
          failureReason: `HCM_REJECTED_${definitiveStatus}`,
          nextRetryAt: null,
        },
      );
      logStructured('warn', 'hcm_request_dead_lettered', {
        requestId: req.id,
        employeeId: req.employeeId,
        locationId: req.locationId,
        definitiveStatus,
        reason: 'HCM_REJECTED',
      });
      return;
    }

    const retryCount = req.hcmRetryCount + 1;
    if (retryCount >= TimeOffService.HCM_CRON_MAX_RETRIES) {
      await this.requestRepo.update(
        { id: req.id },
        {
          status: RequestStatus.DEAD_LETTER,
          hcmFiled: false,
          hcmRetryCount: retryCount,
          failureReason: `HCM_RETRY_EXHAUSTED: ${message}`.slice(0, 500),
          nextRetryAt: null,
        },
      );
      logStructured('error', 'hcm_filing_retries_exhausted', {
        requestId: req.id,
        employeeId: req.employeeId,
        locationId: req.locationId,
        retryCount,
        maxRetries: TimeOffService.HCM_CRON_MAX_RETRIES,
        ...serializeError(error),
      });
      return;
    }

    const delay = this.hcmRetryDelayMs(retryCount);
    await this.requestRepo.update(
      { id: req.id },
      {
        status: RequestStatus.APPROVED,
        hcmFiled: false,
        hcmRetryCount: retryCount,
        nextRetryAt: Date.now() + delay,
        failureReason: `HCM_FILING_FAILED: ${message}`.slice(0, 500),
      },
    );
    logStructured('warn', 'hcm_filing_failed_retry_scheduled', {
      requestId: req.id,
      employeeId: req.employeeId,
      locationId: req.locationId,
      retryCount,
      maxRetries: TimeOffService.HCM_CRON_MAX_RETRIES,
      retryDelayMs: delay,
      ...serializeError(error),
    });
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async retryUnfiledDeductions() {
    try {
      await this.retryUnfiledDeductionsCycle();
    } catch (error) {
      logStructured('error', 'retry_cron_failed', serializeError(error));
    }
  }

  private async retryUnfiledDeductionsCycle() {
    const now = Date.now();
    const unfiled = await this.claimUnfiledForRetry(now);
    for (const req of unfiled) {
      try {
        await this.withHcmRetry(
          () =>
            this.hcmClient.post(
              `/time-off`,
              {
                requestId: req.id,
                employeeId: req.employeeId,
                locationId: req.locationId,
                days: req.daysRequested,
              },
              { headers: { 'Idempotency-Key': req.id } },
            ),
          {
            operation: 'retry_file_time_off',
            requestId: req.id,
            employeeId: req.employeeId,
            locationId: req.locationId,
          },
        );
        await this.requestRepo.update(
          { id: req.id, status: RequestStatus.APPROVED, hcmFiled: false },
          {
            hcmFiled: true,
            nextRetryAt: null,
            failureReason: null as unknown as string,
          },
        );
      } catch (error) {
        logStructured('warn', 'retry_filing_attempt_failed', {
          requestId: req.id,
          employeeId: req.employeeId,
          locationId: req.locationId,
          ...serializeError(error),
        });
        await this.recordHcmFilingFailure(req, error);
      }
    }

    // Recover requests claimed but never finalized (e.g. process crash or
    // local save failure after HCM accepted the filing). The idempotency key
    // ensures HCM is not debited twice when replaying the filing.
    const processing = await this.claimStaleProcessing(now);
    for (const req of processing) {
      try {
        await this.withHcmRetry(
          () =>
            this.hcmClient.post(
              `/time-off`,
              {
                requestId: req.id,
                employeeId: req.employeeId,
                locationId: req.locationId,
                days: req.daysRequested,
              },
              { headers: { 'Idempotency-Key': req.id } },
            ),
          {
            operation: 'recover_stale_processing',
            requestId: req.id,
            employeeId: req.employeeId,
            locationId: req.locationId,
          },
        );
        await this.finalizeApproval(req.id, {
          status: RequestStatus.APPROVED,
          hcmFiled: true,
        });
      } catch (error) {
        const definitiveStatus = this.definitiveHcmStatus(error);
        if (definitiveStatus !== undefined) {
          await this.finalizeApproval(req.id, {
            status: RequestStatus.FAILED,
            hcmFiled: false,
            failureReason:
              definitiveStatus === 400
                ? 'HCM_REJECTED_400'
                : `HCM_REJECTED_${definitiveStatus}`,
            releaseReserved: true,
          });
          logStructured('warn', 'hcm_rejected_during_recovery', {
            requestId: req.id,
            employeeId: req.employeeId,
            locationId: req.locationId,
            definitiveStatus,
          });
        } else if (this.isTransientHcmError(error)) {
          // Transient failure: keep the optimistic approval; the unfiled loop
          // will retry the filing with the same idempotency key.
          await this.finalizeApproval(req.id, {
            status: RequestStatus.APPROVED,
            hcmFiled: false,
          });
          await this.recordHcmFilingFailure(req, error);
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          const retryCount = req.hcmRetryCount + 1;
          if (retryCount >= TimeOffService.HCM_CRON_MAX_RETRIES) {
            await this.finalizeApproval(req.id, {
              status: RequestStatus.FAILED,
              hcmFiled: false,
              failureReason: `HCM_RETRY_EXHAUSTED: ${message}`.slice(0, 500),
              releaseReserved: true,
            });
            logStructured('error', 'recovery_finalize_retries_exhausted', {
              requestId: req.id,
              employeeId: req.employeeId,
              locationId: req.locationId,
              retryCount,
              maxRetries: TimeOffService.HCM_CRON_MAX_RETRIES,
              ...serializeError(error),
            });
          } else {
            const delay = this.hcmRetryDelayMs(retryCount);
            await this.requestRepo.update(
              { id: req.id },
              {
                hcmRetryCount: retryCount,
                nextRetryAt: Date.now() + delay,
              },
            );
            logStructured('warn', 'recovery_finalize_failed_retry_scheduled', {
              requestId: req.id,
              employeeId: req.employeeId,
              locationId: req.locationId,
              retryCount,
              retryDelayMs: delay,
              ...serializeError(error),
            });
          }
        }
      }
    }
  }

  async manualSync(employeeId: string, locationId: string) {
    let hcmBalance: number;
    try {
      const res = await this.withHcmRetry(
        () =>
          this.hcmClient.get<unknown>(`/balances/${employeeId}/${locationId}`),
        { operation: 'manual_sync_balance', employeeId, locationId },
      );
      const parsed = parseHcmBalance(res.data);
      if (parsed === undefined) {
        throw new BadGatewayException('HCM returned an invalid balance');
      }
      hcmBalance = parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logStructured('error', 'manual_sync_hcm_failed', {
        employeeId,
        locationId,
        ...serializeError(error),
      });
      try {
        await this.syncLogRepo.save(
          this.syncLogRepo.create({
            syncType: 'REALTIME',
            employeeId,
            status: 'FAILURE',
            details: `locationId=${locationId}; error=${message}`.slice(0, 500),
          }),
        );
      } catch (logError) {
        logStructured('error', 'manual_sync_failure_log_write_failed', {
          employeeId,
          locationId,
          ...serializeError(logError),
        });
      }
      if (error instanceof BadGatewayException) throw error;
      throw new BadGatewayException('HCM balance check failed');
    }

    const updated = await this.syncBalances(
      [{ employeeId, locationId, balance: Math.max(0, hcmBalance) }],
      'REALTIME',
      { throwOnError: true, touchLastSyncedAt: true },
    );
    return updated[0];
  }

  private static readonly DEFAULT_PAGE_SIZE = 50;
  private static readonly MAX_PAGE_SIZE = 200;

  private resolvePagination(limit?: number, offset?: number) {
    const safeLimit =
      limit === undefined
        ? TimeOffService.DEFAULT_PAGE_SIZE
        : Math.min(
            Math.max(Math.trunc(limit), 1),
            TimeOffService.MAX_PAGE_SIZE,
          );
    const safeOffset =
      offset === undefined ? 0 : Math.max(0, Math.trunc(offset));
    return { take: safeLimit, skip: safeOffset };
  }

  async getEmployeeBalances(
    employeeId: string,
    limit?: number,
    offset?: number,
  ) {
    return this.balanceRepo.find({
      where: { employeeId },
      order: { locationId: 'ASC' },
      ...this.resolvePagination(limit, offset),
    });
  }
  async getEmployeeRequests(
    employeeId: string,
    limit?: number,
    offset?: number,
  ) {
    return this.requestRepo.find({
      where: { employeeId },
      order: { createdAt: 'DESC' },
      ...this.resolvePagination(limit, offset),
    });
  }
  /**
   * Atomically transition a PENDING request to a terminal status and release
   * its reserved days in the same transaction. Returns 404 when missing and
   * 409 when the request is no longer PENDING.
   */
  private async transitionPendingRequest(
    requestId: string,
    targetStatus: RequestStatus.REJECTED | RequestStatus.CANCELLED,
    requiredEmployeeId?: string,
  ) {
    return this.runExclusive(() =>
      this.dataSource.transaction(async (manager) => {
        const requestRepo = manager.getRepository(TimeOffRequest);
        const balanceRepo = manager.getRepository(LeaveBalance);

        const existing = await requestRepo.findOne({
          where: { id: requestId },
        });
        if (!existing) {
          throw new NotFoundException('Request not found');
        }
        if (
          requiredEmployeeId !== undefined &&
          existing.employeeId !== requiredEmployeeId
        ) {
          throw new ForbiddenException('You can only cancel your own requests');
        }

        const result = await requestRepo.update(
          { id: requestId, status: RequestStatus.PENDING },
          { status: targetStatus },
        );
        if (!result.affected) {
          const current = await requestRepo.findOne({
            where: { id: requestId },
          });
          if (!current) {
            throw new NotFoundException('Request not found');
          }
          throw new ConflictException(
            `Request is not pending (current status: ${current.status})`,
          );
        }

        const req = await requestRepo.findOneOrFail({
          where: { id: requestId },
        });
        const balance = await balanceRepo.findOne({
          where: { employeeId: req.employeeId, locationId: req.locationId },
        });
        if (balance) {
          await this.updateBalanceVersioned(manager, balance, {
            reservedDays: balance.reservedDays - req.daysRequested,
          });
        }
        return req;
      }),
    );
  }

  async rejectRequest(requestId: string) {
    return this.transitionPendingRequest(requestId, RequestStatus.REJECTED);
  }
  async cancelRequest(requestId: string, employeeId: string) {
    return this.transitionPendingRequest(
      requestId,
      RequestStatus.CANCELLED,
      employeeId,
    );
  }
}
