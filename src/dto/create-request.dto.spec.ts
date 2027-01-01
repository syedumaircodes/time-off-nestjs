import { describe, it, expect } from 'bun:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BatchSyncDto } from './batch-sync.dto';
import { CreateRequestDto } from './create-request.dto';

async function errorsFor<T extends object>(cls: new () => T, plain: unknown) {
  return validate(plainToInstance(cls, plain) as object);
}

describe('DTO validation', () => {
  it('accepts whole and half-day request values', async () => {
    expect(
      await errorsFor(CreateRequestDto, { locationId: 'loc1', days: 0.5 }),
    ).toHaveLength(0);
    expect(
      await errorsFor(CreateRequestDto, { locationId: 'loc1', days: 2.5 }),
    ).toHaveLength(0);
  });

  it('rejects non-half-day and out-of-range request values', async () => {
    expect(
      await errorsFor(CreateRequestDto, {
        locationId: 'loc1',
        days: 0.25,
      }).then((errors) => errors.length),
    ).toBeGreaterThan(0);
    expect(
      await errorsFor(CreateRequestDto, { locationId: 'loc1', days: 0 }).then(
        (errors) => errors.length,
      ),
    ).toBeGreaterThan(0);
    expect(
      await errorsFor(CreateRequestDto, { locationId: 'loc1', days: 400 }).then(
        (errors) => errors.length,
      ),
    ).toBeGreaterThan(0);
  });

  it('rejects missing location and non-half-day batch balances', async () => {
    expect(
      await errorsFor(CreateRequestDto, { days: 1 }).then(
        (errors) => errors.length,
      ),
    ).toBeGreaterThan(0);
    expect(
      await errorsFor(BatchSyncDto, {
        balances: [{ employeeId: 'e', locationId: 'l', balance: 1.25 }],
      }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(BatchSyncDto, {
        balances: [{ employeeId: 'e', locationId: 'l', balance: 1.5 }],
      }),
    ).toHaveLength(0);
  });
});
