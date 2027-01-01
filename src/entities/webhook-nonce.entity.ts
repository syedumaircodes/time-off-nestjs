import {
  Entity,
  Column,
  PrimaryColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';

/**
 * Webhook nonces seen by any app instance, kept until the replay window
 * (WEBHOOK_MAX_SKEW_MS) expires. Because the table lives in the shared
 * database, replay protection survives restarts and covers every instance
 * that shares the store — unlike a per-process in-memory map.
 */
@Entity()
@Index('IDX_webhook_nonce_expires_at', ['expiresAt'])
export class WebhookNonce {
  @PrimaryColumn({ length: 200 })
  nonce: string;

  // Epoch milliseconds after which the nonce may be forgotten.
  @Column('bigint')
  expiresAt: number;

  @CreateDateColumn()
  createdAt: Date;
}
