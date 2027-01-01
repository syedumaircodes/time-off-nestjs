import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1735689600000 implements MigrationInterface {
  name = 'InitialSchema1735689600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "leave_balance" (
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
      CREATE TABLE IF NOT EXISTS "time_off_request" (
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
      CREATE TABLE IF NOT EXISTS "sync_log" (
        "id" varchar PRIMARY KEY NOT NULL,
        "syncType" varchar NOT NULL,
        "employeeId" varchar,
        "status" varchar NOT NULL,
        "details" varchar,
        "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "sync_log"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "time_off_request"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "leave_balance"`);
  }
}
