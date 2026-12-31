import {
  Injectable,
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  BadGatewayException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { LeaveBalance } from './entities/leave-balance.entity';
import {
  TimeOffRequest,
  RequestStatus,
} from './entities/time-off-request.entity';
import { SyncLog } from './entities/sync-log.entity';
import { Cron, CronExpression } from '@nestjs/schedule';
import axios from 'axios';

class VersionMismatchError extends Error {
  constructor() {
    super('VERSION_MISMATCH');
    this.name = 'VersionMismatchError';
  }
}

@Injectable()
export class TimeOffService {
  private readonly logger = new Logger(TimeOffService.name);
  private readonly HCM_URL = 'http://localhost:3001';
  // SQLite has a single connection, so concurrent transactions cannot overlap.
  private submitQueue: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(LeaveBalance)
    private balanceRepo: Repository<LeaveBalance>,
    @InjectRepository(TimeOffRequest)
    private requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(SyncLog)
    private syncLogRepo: Repository<SyncLog>,
    private dataSource: DataSource,
  ) {}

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
  async submitRequest(
    employeeId: string,
    locationId: string,
    days: number,
    requestId?: string,
  ) {
    if (requestId) {
      const existing = await this.requestRepo.findOne({
        where: { id: requestId },
      });
      if (existing) return existing;
    }

    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      try {
        return await this.runExclusive(() =>
          this.dataSource.transaction(async (manager) => {
            const balanceRepo = manager.getRepository(LeaveBalance);
            const requestRepo = manager.getRepository(TimeOffRequest);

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
          // Wait briefly to allow the other request to finish
          await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
          continue;
        }
        throw error;
      }
    }
    throw new ConflictException(
      'High contention on balance. Please try again.',
    );
  }

  /**
   * Atomically claim a PENDING request so only one approval can proceed.
   * Concurrent callers receive a 400 because the request is no longer PENDING.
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
          throw new BadRequestException(
            'Request is no longer pending or does not exist',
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
    let hcmRes;
    try {
      hcmRes = await axios.get(
        `${this.HCM_URL}/balances/${request.employeeId}/${request.locationId}`,
      );
    } catch (error) {
      if (error.response?.status === 400) {
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason: 'HCM_BALANCE_CHECK_REJECTED',
          releaseReserved: true,
        });
        throw new BadGatewayException('HCM rejected balance check (400)');
      }
      // HCM unavailable: optimistically approve, cron will file idempotently.
      this.logger.warn(`HCM Down. Optimistic Approval for ${requestId}`);
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: false,
      });
    }

    if (hcmRes.data.balance < request.daysRequested) {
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
      await axios.post(
        `${this.HCM_URL}/time-off`,
        {
          requestId: request.id,
          employeeId: request.employeeId,
          locationId: request.locationId,
          days: request.daysRequested,
        },
        { headers: { 'Idempotency-Key': request.id } },
      );
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: true,
      });
    } catch (error) {
      if (error.response?.status === 400) {
        await this.finalizeApproval(requestId, {
          status: RequestStatus.FAILED,
          hcmFiled: false,
          failureReason: 'HCM_REJECTED_400',
          releaseReserved: true,
        });
        throw new BadGatewayException('HCM rejected request (400)');
      }

      // TRD 4.6 Resilience: local approval, cron retries with same key.
      this.logger.warn(`HCM Down. Optimistic Approval for ${requestId}`);
      return await this.finalizeApproval(requestId, {
        status: RequestStatus.APPROVED,
        hcmFiled: false,
      });
    }
  }

  /**
   * TRD 4.5 & 7.3: Selective Failure Logic
   */
  async syncBatchBalances(
    balances: { employeeId: string; locationId: string; balance: number }[],
  ) {
    for (const item of balances) {
      await this.runExclusive(() =>
        this.dataSource.transaction(async (manager) => {
          const balanceRepo = manager.getRepository(LeaveBalance);
          const requestRepo = manager.getRepository(TimeOffRequest);
          const available = Math.max(0, item.balance);

          let local = await balanceRepo.findOne({
            where: {
              employeeId: item.employeeId,
              locationId: item.locationId,
            },
          });

          let isNew = false;
          if (!local) {
            isNew = true;
            local = await balanceRepo.save(
              balanceRepo.create({
                employeeId: item.employeeId,
                locationId: item.locationId,
                availableDays: available,
                reservedDays: 0,
              }),
            );
          }

          // TRD 4.5: Selective Fail. Check requests one-by-one.
          const pendings = await requestRepo.find({
            where: {
              employeeId: item.employeeId,
              locationId: item.locationId,
              status: RequestStatus.PENDING,
            },
            order: { createdAt: 'ASC' }, // Oldest requests get priority
          });

          let trackedAvailable = available;
          let reservedDays = local.reservedDays;
          for (const req of pendings) {
            if (req.daysRequested <= trackedAvailable) {
              // This request still fits in the new balance
              trackedAvailable -= req.daysRequested;
            } else {
              // This request breaches the new balance - FAIL IT
              req.status = RequestStatus.FAILED;
              req.failureReason = 'BALANCE_REDUCED_BY_HCM';
              reservedDays = Math.max(0, reservedDays - req.daysRequested);
              await requestRepo.save(req);
              // trackedAvailable doesn't change because this request is no longer reserved
            }
          }

          if (!isNew) {
            await this.updateBalanceVersioned(manager, local, {
              availableDays: available,
              reservedDays,
            });
          }
        }),
      );
    }
    await this.syncLogRepo.save(
      this.syncLogRepo.create({ syncType: 'BATCH', status: 'SUCCESS' }),
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async retryUnfiledDeductions() {
    const unfiled = await this.requestRepo.find({
      where: { status: RequestStatus.APPROVED, hcmFiled: false },
    });
    for (const req of unfiled) {
      try {
        await axios.post(
          `${this.HCM_URL}/time-off`,
          {
            requestId: req.id,
            employeeId: req.employeeId,
            locationId: req.locationId,
            days: req.daysRequested,
          },
          { headers: { 'Idempotency-Key': req.id } },
        );
        await this.requestRepo.update(
          { id: req.id, status: RequestStatus.APPROVED, hcmFiled: false },
          { hcmFiled: true },
        );
      } catch (e) {}
    }

    // Recover requests claimed but never finalized (e.g. process crash or
    // local save failure after HCM accepted the filing). The idempotency key
    // ensures HCM is not debited twice when replaying the filing.
    const processing = await this.requestRepo.find({
      where: { status: RequestStatus.PROCESSING },
    });
    for (const req of processing) {
      try {
        await axios.post(
          `${this.HCM_URL}/time-off`,
          {
            requestId: req.id,
            employeeId: req.employeeId,
            locationId: req.locationId,
            days: req.daysRequested,
          },
          { headers: { 'Idempotency-Key': req.id } },
        );
        await this.finalizeApproval(req.id, {
          status: RequestStatus.APPROVED,
          hcmFiled: true,
        });
      } catch (error) {
        if (error.response?.status === 400) {
          await this.finalizeApproval(req.id, {
            status: RequestStatus.FAILED,
            hcmFiled: false,
            failureReason: 'HCM_REJECTED_400',
            releaseReserved: true,
          });
        } else {
          await this.finalizeApproval(req.id, {
            status: RequestStatus.APPROVED,
            hcmFiled: false,
          });
        }
      }
    }
  }

  async manualSync(employeeId: string, locationId: string) {
    const res = await axios.get(
      `${this.HCM_URL}/balances/${employeeId}/${locationId}`,
    );
    const available = Math.max(0, res.data.balance);

    return this.runExclusive(() =>
      this.dataSource.transaction(async (manager) => {
        const balanceRepo = manager.getRepository(LeaveBalance);
        let balance = await balanceRepo.findOne({
          where: { employeeId, locationId },
        });
        if (!balance) {
          return await balanceRepo.save(
            balanceRepo.create({
              employeeId,
              locationId,
              availableDays: available,
              reservedDays: 0,
              lastSyncedAt: new Date(),
            }),
          );
        }
        return await this.updateBalanceVersioned(manager, balance, {
          availableDays: available,
          reservedDays: Math.min(balance.reservedDays, available),
          lastSyncedAt: new Date(),
        });
      }),
    );
  }

  async getEmployeeBalances(employeeId: string) {
    return this.balanceRepo.find({ where: { employeeId } });
  }
  async getEmployeeRequests(employeeId: string) {
    return this.requestRepo.find({
      where: { employeeId },
      order: { createdAt: 'DESC' },
    });
  }
  async rejectRequest(requestId: string) {
    return this.runExclusive(() =>
      this.dataSource.transaction(async (manager) => {
        const requestRepo = manager.getRepository(TimeOffRequest);
        const balanceRepo = manager.getRepository(LeaveBalance);

        const result = await requestRepo.update(
          { id: requestId, status: RequestStatus.PENDING },
          { status: RequestStatus.REJECTED },
        );
        if (!result.affected) return;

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
  async cancelRequest(requestId: string, employeeId: string) {
    const request = await this.requestRepo.findOne({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException('Request not found');
    }
    if (request.employeeId !== employeeId) {
      throw new ForbiddenException('You can only cancel your own requests');
    }
    return this.rejectRequest(requestId);
  }
}
