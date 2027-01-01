import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Shared, persistent store for webhook nonces so replay protection works
 * across app instances and after restarts. The nonce primary key makes the
 * first-writer claim atomic; `ON CONFLICT DO NOTHING` turns a duplicate into
 * a no-op instead of an error.
 */
export class CreateWebhookNonceTable1735689600004 implements MigrationInterface {
  name = 'CreateWebhookNonceTable1735689600004';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "webhook_nonce" (
        "nonce" varchar PRIMARY KEY NOT NULL,
        "expiresAt" bigint NOT NULL,
        "createdAt" datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_webhook_nonce_expires_at" ON "webhook_nonce" ("expiresAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_webhook_nonce_expires_at"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "webhook_nonce"`);
  }
}
