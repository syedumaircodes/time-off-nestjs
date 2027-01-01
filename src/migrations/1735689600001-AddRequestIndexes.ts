import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRequestIndexes1735689600001 implements MigrationInterface {
  name = 'AddRequestIndexes1735689600001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Bring databases created before these columns existed up to date so the
    // composite index below can be created safely.
    if (!(await queryRunner.hasColumn('time_off_request', 'hcmRetryCount'))) {
      await queryRunner.query(
        `ALTER TABLE "time_off_request" ADD COLUMN "hcmRetryCount" integer NOT NULL DEFAULT (0)`,
      );
    }
    if (!(await queryRunner.hasColumn('time_off_request', 'nextRetryAt'))) {
      await queryRunner.query(
        `ALTER TABLE "time_off_request" ADD COLUMN "nextRetryAt" bigint`,
      );
    }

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

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_time_off_request_status_filed_retry_created"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_time_off_request_employee_created"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_time_off_request_employee_location_status_created"`,
    );
  }
}
