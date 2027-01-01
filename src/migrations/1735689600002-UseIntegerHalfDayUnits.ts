import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Convert day-based FLOAT columns into exact INTEGER half-day units and add
 * database check constraints. Existing values are rounded to the nearest half
 * day while migrating.
 */
export class UseIntegerHalfDayUnits1735689600002 implements MigrationInterface {
  name = 'UseIntegerHalfDayUnits1735689600002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const hasNewBalanceColumns = await queryRunner.hasColumn(
      'leave_balance',
      'availableHalfDays',
    );
    if (
      !hasNewBalanceColumns &&
      (await queryRunner.hasColumn('leave_balance', 'availableDays'))
    ) {
      await queryRunner.query(`
        CREATE TABLE "leave_balance_new" (
          "id" varchar PRIMARY KEY NOT NULL,
          "employeeId" varchar NOT NULL,
          "locationId" varchar NOT NULL,
          "availableHalfDays" integer NOT NULL DEFAULT (0),
          "reservedHalfDays" integer NOT NULL DEFAULT (0),
          "lastSyncedAt" datetime,
          "version" integer NOT NULL DEFAULT (1),
          CONSTRAINT "UQ_leave_balance_employee_location" UNIQUE ("employeeId", "locationId"),
          CONSTRAINT "CHK_leave_balance_available_half_days" CHECK ("availableHalfDays" >= 0 AND "availableHalfDays" = CAST("availableHalfDays" AS INTEGER)),
          CONSTRAINT "CHK_leave_balance_reserved_half_days" CHECK ("reservedHalfDays" >= 0 AND "reservedHalfDays" <= "availableHalfDays" AND "reservedHalfDays" = CAST("reservedHalfDays" AS INTEGER))
        )
      `);
      await queryRunner.query(`
        INSERT INTO "leave_balance_new"
          ("id", "employeeId", "locationId", "availableHalfDays", "reservedHalfDays", "lastSyncedAt", "version")
        SELECT
          "id",
          "employeeId",
          "locationId",
          CAST(ROUND(MAX(0, "availableDays") * 2) AS INTEGER),
          CAST(ROUND(MIN(MAX(0, "reservedDays"), MAX(0, "availableDays")) * 2) AS INTEGER),
          "lastSyncedAt",
          "version"
        FROM "leave_balance"
      `);
      await queryRunner.query(`DROP TABLE "leave_balance"`);
      await queryRunner.query(
        `ALTER TABLE "leave_balance_new" RENAME TO "leave_balance"`,
      );
    }

    const hasNewRequestColumn = await queryRunner.hasColumn(
      'time_off_request',
      'daysRequestedHalfDays',
    );
    if (
      !hasNewRequestColumn &&
      (await queryRunner.hasColumn('time_off_request', 'daysRequested'))
    ) {
      await queryRunner.query(`
        CREATE TABLE "time_off_request_new" (
          "id" varchar PRIMARY KEY NOT NULL,
          "employeeId" varchar NOT NULL,
          "locationId" varchar NOT NULL,
          "daysRequestedHalfDays" integer NOT NULL,
          "status" varchar NOT NULL DEFAULT ('PENDING'),
          "hcmFiled" boolean NOT NULL DEFAULT (0),
          "failureReason" varchar,
          "hcmRetryCount" integer NOT NULL DEFAULT (0),
          "nextRetryAt" bigint,
          "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
          "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
          CONSTRAINT "CHK_time_off_request_days_requested_half_days" CHECK ("daysRequestedHalfDays" > 0 AND "daysRequestedHalfDays" = CAST("daysRequestedHalfDays" AS INTEGER))
        )
      `);
      await queryRunner.query(`
        INSERT INTO "time_off_request_new"
          ("id", "employeeId", "locationId", "daysRequestedHalfDays", "status", "hcmFiled", "failureReason", "hcmRetryCount", "nextRetryAt", "createdAt", "updatedAt")
        SELECT
          "id",
          "employeeId",
          "locationId",
          CAST(ROUND("daysRequested" * 2) AS INTEGER),
          "status",
          "hcmFiled",
          "failureReason",
          "hcmRetryCount",
          "nextRetryAt",
          "createdAt",
          "updatedAt"
        FROM "time_off_request"
      `);
      await queryRunner.query(`DROP TABLE "time_off_request"`);
      await queryRunner.query(
        `ALTER TABLE "time_off_request_new" RENAME TO "time_off_request"`,
      );

      // Recreate request indexes dropped with the old table.
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_employee_location_status_created"
        ON "time_off_request" ("employeeId", "locationId", "status", "createdAt")
      `);
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_employee_created"
        ON "time_off_request" ("employeeId", "createdAt")
      `);
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_status_filed_retry_created"
        ON "time_off_request" ("status", "hcmFiled", "nextRetryAt", "createdAt")
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasColumn('leave_balance', 'availableHalfDays')) {
      await queryRunner.query(`
        CREATE TABLE "leave_balance_old" (
          "id" varchar PRIMARY KEY NOT NULL,
          "employeeId" varchar NOT NULL,
          "locationId" varchar NOT NULL,
          "availableDays" float NOT NULL DEFAULT (0),
          "reservedDays" float NOT NULL DEFAULT (0),
          "lastSyncedAt" datetime,
          "version" integer NOT NULL DEFAULT (1),
          CONSTRAINT "UQ_leave_balance_employee_location" UNIQUE ("employeeId", "locationId")
        )
      `);
      await queryRunner.query(`
        INSERT INTO "leave_balance_old"
          ("id", "employeeId", "locationId", "availableDays", "reservedDays", "lastSyncedAt", "version")
        SELECT
          "id",
          "employeeId",
          "locationId",
          "availableHalfDays" / 2.0,
          "reservedHalfDays" / 2.0,
          "lastSyncedAt",
          "version"
        FROM "leave_balance"
      `);
      await queryRunner.query(`DROP TABLE "leave_balance"`);
      await queryRunner.query(
        `ALTER TABLE "leave_balance_old" RENAME TO "leave_balance"`,
      );
    }

    if (
      await queryRunner.hasColumn('time_off_request', 'daysRequestedHalfDays')
    ) {
      await queryRunner.query(`
        CREATE TABLE "time_off_request_old" (
          "id" varchar PRIMARY KEY NOT NULL,
          "employeeId" varchar NOT NULL,
          "locationId" varchar NOT NULL,
          "daysRequested" float NOT NULL,
          "status" varchar NOT NULL DEFAULT ('PENDING'),
          "hcmFiled" boolean NOT NULL DEFAULT (0),
          "failureReason" varchar,
          "hcmRetryCount" integer NOT NULL DEFAULT (0),
          "nextRetryAt" bigint,
          "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
          "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
        )
      `);
      await queryRunner.query(`
        INSERT INTO "time_off_request_old"
          ("id", "employeeId", "locationId", "daysRequested", "status", "hcmFiled", "failureReason", "hcmRetryCount", "nextRetryAt", "createdAt", "updatedAt")
        SELECT
          "id",
          "employeeId",
          "locationId",
          "daysRequestedHalfDays" / 2.0,
          "status",
          "hcmFiled",
          "failureReason",
          "hcmRetryCount",
          "nextRetryAt",
          "createdAt",
          "updatedAt"
        FROM "time_off_request"
      `);
      await queryRunner.query(`DROP TABLE "time_off_request"`);
      await queryRunner.query(
        `ALTER TABLE "time_off_request_old" RENAME TO "time_off_request"`,
      );
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_employee_location_status_created"
        ON "time_off_request" ("employeeId", "locationId", "status", "createdAt")
      `);
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_employee_created"
        ON "time_off_request" ("employeeId", "createdAt")
      `);
      await queryRunner.query(`
        CREATE INDEX IF NOT EXISTS "IDX_time_off_request_status_filed_retry_created"
        ON "time_off_request" ("status", "hcmFiled", "nextRetryAt", "createdAt")
      `);
    }
  }
}
