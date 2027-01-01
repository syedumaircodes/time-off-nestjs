import 'reflect-metadata';
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AxiosInstance } from 'axios';
import { DataSource, Repository } from 'typeorm';
import { LeaveBalance } from './entities/leave-balance.entity';
import {
  TimeOffRequest,
  RequestStatus,
} from './entities/time-off-request.entity';
import { SyncLog } from './entities/sync-log.entity';
import { TimeOffService } from './time-off.service';

const employeeId = 'employee-1';
const locationId = 'location-1';

function hcmError(status: number): Error {
  return Object.assign(new Error(`HCM error ${status}`), {
    isAxiosError: true,
    response: { status },
  });
}

function getHcmClient(service: TimeOffService): AxiosInstance {
  return (service as unknown as { hcmClient: AxiosInstance }).hcmClient;
}

describe('TimeOffService', () => {
  let dataSource: DataSource;
  let service: TimeOffService;
  let balanceRepo: Repository<LeaveBalance>;
  let requestRepo: Repository<TimeOffRequest>;
  let syncLogRepo: Repository<SyncLog>;

  beforeEach(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [LeaveBalance, TimeOffRequest, SyncLog],
      synchronize: true,
    });
    await dataSource.initialize();

    const config = {
      get: (key: string) =>
        ({
          HCM_BASE_URL: 'http://127.0.0.1:65535',
          HCM_CONNECT_TIMEOUT_MS: 100,
          HCM_READ_TIMEOUT_MS: 100,
        })[key],
    } as unknown as ConfigService;

    balanceRepo = dataSource.getRepository(LeaveBalance);
    requestRepo = dataSource.getRepository(TimeOffRequest);
    syncLogRepo = dataSource.getRepository(SyncLog);
    service = new TimeOffService(
      balanceRepo,
      requestRepo,
      syncLogRepo,
      dataSource,
      config,
    );
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  async function seedBalance(availableDays: number): Promise<void> {
    await balanceRepo.save(
      balanceRepo.create({
        employeeId,
        locationId,
        availableDays,
        reservedDays: 0,
      }),
    );
  }

  it('rejects requests exceeding the effective balance without writing', async () => {
    await seedBalance(2);

    await expect(
      service.submitRequest(employeeId, locationId, 2.5),
    ).rejects.toBeInstanceOf(BadRequestException);

    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(2);
    expect(balance.reservedDays).toBe(0);
    expect(await requestRepo.count()).toBe(0);
  });

  it('rejects invalid idempotency keys', async () => {
    await seedBalance(2);

    await expect(
      service.submitRequest(employeeId, locationId, 1, '   '),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await requestRepo.count()).toBe(0);
  });

  it('rolls back reserved days when the request insert fails', async () => {
    await seedBalance(10);

    // Zero days violates the DB check constraint on daysRequestedHalfDays,
    // exercising rollback of the preceding balance update.
    await expect(
      service.submitRequest(employeeId, locationId, 0),
    ).rejects.toBeDefined();

    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(10);
    expect(balance.reservedDays).toBe(0);
    expect(await requestRepo.count()).toBe(0);
  });

  it('serializes concurrent submissions and never double-spends', async () => {
    await seedBalance(10);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        service.submitRequest(employeeId, locationId, 6),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(9);
    for (const result of rejected) {
      expect(result.status === 'rejected' && result.reason).toBeInstanceOf(
        BadRequestException,
      );
    }

    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(10);
    expect(balance.reservedDays).toBe(6);
    expect(await requestRepo.count()).toBe(1);
  });

  it('retries transient HCM failures and files the approved request', async () => {
    await seedBalance(10);
    const request = await service.submitRequest(employeeId, locationId, 6);
    const client = getHcmClient(service);
    const getSpy = spyOn(client, 'get')
      .mockRejectedValueOnce(hcmError(500))
      .mockRejectedValueOnce(hcmError(503))
      .mockResolvedValueOnce({ data: { balance: 10 } });
    const postSpy = spyOn(client, 'post').mockResolvedValueOnce({
      data: { success: true },
    });

    const approved = await service.approveRequest(request.id);

    expect(getSpy).toHaveBeenCalledTimes(3);
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(approved.status).toBe(RequestStatus.APPROVED);
    expect(approved.hcmFiled).toBe(true);

    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(4);
    expect(balance.reservedDays).toBe(0);
  });

  it('does not retry definitive HCM 4xx failures and releases reserved days', async () => {
    await seedBalance(10);
    const request = await service.submitRequest(employeeId, locationId, 2);
    const client = getHcmClient(service);
    const getSpy = spyOn(client, 'get').mockRejectedValue(hcmError(400));
    const postSpy = spyOn(client, 'post');

    await expect(service.approveRequest(request.id)).rejects.toBeInstanceOf(
      BadGatewayException,
    );

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).not.toHaveBeenCalled();

    const stored = await requestRepo.findOneByOrFail({ id: request.id });
    expect(stored.status).toBe(RequestStatus.FAILED);
    expect(stored.failureReason).toBe('HCM_BALANCE_CHECK_REJECTED');
    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.reservedDays).toBe(0);
  });

  it('manual sync fails pending requests that breach the updated balance', async () => {
    await seedBalance(10);
    const pending = await requestRepo.save(
      requestRepo.create({
        employeeId,
        locationId,
        daysRequested: 2,
        status: RequestStatus.PENDING,
      }),
    );
    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    balance.reservedDays = 2;
    await balanceRepo.save(balance);

    const client = getHcmClient(service);
    spyOn(client, 'get').mockResolvedValueOnce({ data: { balance: 1 } });

    const synced = await service.manualSync(employeeId, locationId);

    expect(synced.availableDays).toBe(1);
    expect(synced.reservedDays).toBe(0);
    expect(synced.lastSyncedAt).toBeInstanceOf(Date);

    const stored = await requestRepo.findOneByOrFail({ id: pending.id });
    expect(stored.status).toBe(RequestStatus.FAILED);
    expect(stored.failureReason).toBe('BALANCE_REDUCED_BY_HCM');

    const logs = await syncLogRepo.find();
    expect(logs).toHaveLength(1);
    expect(logs[0].syncType).toBe('REALTIME');
    expect(logs[0].status).toBe('SUCCESS');
    expect(logs[0].employeeId).toBe(employeeId);
  });

  it('manual sync keeps pending requests that still fit the updated balance', async () => {
    await seedBalance(10);
    const pending = await requestRepo.save(
      requestRepo.create({
        employeeId,
        locationId,
        daysRequested: 2,
        status: RequestStatus.PENDING,
      }),
    );
    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    balance.reservedDays = 2;
    await balanceRepo.save(balance);

    const client = getHcmClient(service);
    spyOn(client, 'get').mockResolvedValueOnce({ data: { balance: 5 } });

    const synced = await service.manualSync(employeeId, locationId);

    expect(synced.availableDays).toBe(5);
    expect(synced.reservedDays).toBe(2);
    expect(synced.lastSyncedAt).toBeInstanceOf(Date);
    const stored = await requestRepo.findOneByOrFail({ id: pending.id });
    expect(stored.status).toBe(RequestStatus.PENDING);
  });

  it('manual sync maps HCM failures to BadGateway and records a REALTIME failure log', async () => {
    await seedBalance(10);
    const client = getHcmClient(service);
    const getSpy = spyOn(client, 'get').mockRejectedValue(hcmError(400));

    await expect(
      service.manualSync(employeeId, locationId),
    ).rejects.toBeInstanceOf(BadGatewayException);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(10);

    const logs = await syncLogRepo.find();
    expect(logs).toHaveLength(1);
    expect(logs[0].syncType).toBe('REALTIME');
    expect(logs[0].status).toBe('FAILURE');
    expect(logs[0].details).toContain(`locationId=${locationId}`);
    expect(logs[0].details).toContain('HCM error 400');
  });

  it('manual sync rejects invalid HCM balance payloads and logs the failure', async () => {
    await seedBalance(10);
    const client = getHcmClient(service);
    spyOn(client, 'get').mockResolvedValueOnce({ data: { balance: 1.25 } });

    await expect(
      service.manualSync(employeeId, locationId),
    ).rejects.toBeInstanceOf(BadGatewayException);

    const balance = await balanceRepo.findOneByOrFail({
      employeeId,
      locationId,
    });
    expect(balance.availableDays).toBe(10);
    const logs = await syncLogRepo.find();
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('FAILURE');
  });

  it('records a retryable failure when the cron cannot file to HCM', async () => {
    await balanceRepo.save(
      balanceRepo.create({
        employeeId,
        locationId,
        availableDays: 8,
        reservedDays: 0,
      }),
    );
    const request = await requestRepo.save(
      requestRepo.create({
        employeeId,
        locationId,
        daysRequested: 2,
        status: RequestStatus.APPROVED,
        hcmFiled: false,
      }),
    );
    const client = getHcmClient(service);
    const postSpy = spyOn(client, 'post').mockRejectedValue(hcmError(500));

    await service.retryUnfiledDeductions();

    expect(postSpy).toHaveBeenCalledTimes(3);
    for (const call of postSpy.mock.calls) {
      expect(call[2]).toEqual({
        headers: { 'Idempotency-Key': request.id },
      });
    }
    const stored = await requestRepo.findOneByOrFail({ id: request.id });
    expect(stored.status).toBe(RequestStatus.APPROVED);
    expect(stored.hcmFiled).toBe(false);
    expect(stored.hcmRetryCount).toBe(1);
    expect(stored.failureReason).toContain('HCM_FILING_FAILED');
    expect(stored.nextRetryAt).toBeGreaterThan(Date.now());
  });
});
