import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Shared, persistent webhook nonce store.
 *
 * The in-memory map this replaces only saw nonces on one process, so replays
 * succeeded against a second instance or after a restart. Rows live in the
 * shared database until the replay window passes, which makes replay
 * protection fleet-wide: every instance (and a restarted one) observes the
 * same nonces, and the nonce primary key turns the first-writer claim into an
 * atomic operation — two instances racing the same delivery cannot both win.
 */
@Injectable()
export class WebhookNonceStore {
  constructor(private readonly dataSource: DataSource) {}

  /** Forget nonces whose replay window has closed. */
  async sweepExpired(now: number): Promise<void> {
    await this.dataSource.query(
      `DELETE FROM "webhook_nonce" WHERE "expiresAt" <= ?`,
      [now],
    );
  }

  /**
   * Atomically claim `nonce` until `expiresAt`. Resolves true when this call
   * recorded the nonce first (fresh delivery), false when another instance or
   * an earlier request already claimed it (replay).
   */
  async claim(nonce: string, expiresAt: number): Promise<boolean> {
    const queryRunner = this.dataSource.createQueryRunner();
    try {
      const result = await queryRunner.query(
        `INSERT INTO "webhook_nonce" ("nonce", "expiresAt") VALUES (?, ?) ON CONFLICT ("nonce") DO NOTHING`,
        [nonce, expiresAt],
        true,
      );
      return result?.affected === 1;
    } finally {
      await queryRunner.release();
    }
  }
}
