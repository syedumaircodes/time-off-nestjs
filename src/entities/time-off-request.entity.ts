import {
  Entity,
  Column,
  Index,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Check,
} from 'typeorm';
import { halfDayUnitsTransformer } from './half-day.transformer';

export enum RequestStatus {
  PENDING = 'PENDING',
  // Internal claim state while an approval is being processed/filed to HCM.
  PROCESSING = 'PROCESSING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  FAILED = 'FAILED',
  // Terminal state: HCM filing was rejected or exhausted retries and needs
  // manual reconciliation. Not picked up by the retry cron.
  DEAD_LETTER = 'DEAD_LETTER',
}

@Entity()
@Index('IDX_time_off_request_employee_location_status_created', [
  'employeeId',
  'locationId',
  'status',
  'createdAt',
])
@Index('IDX_time_off_request_employee_created', ['employeeId', 'createdAt'])
@Index('IDX_time_off_request_status_filed_retry_created', [
  'status',
  'hcmFiled',
  'nextRetryAt',
  'createdAt',
])
@Check(
  'CHK_time_off_request_days_requested_half_days',
  '"daysRequestedHalfDays" > 0 AND "daysRequestedHalfDays" = CAST("daysRequestedHalfDays" AS INTEGER)',
)
@Check(
  'CHK_time_off_request_status',
  '"status" IN (\'PENDING\', \'PROCESSING\', \'APPROVED\', \'REJECTED\', \'CANCELLED\', \'FAILED\', \'DEAD_LETTER\')',
)
@Check(
  'CHK_time_off_request_failure_reason_length',
  '"failureReason" IS NULL OR length("failureReason") <= 500',
)
export class TimeOffRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  employeeId: string;

  @Column()
  locationId: string;

  @Column({
    name: 'daysRequestedHalfDays',
    type: 'integer',
    transformer: halfDayUnitsTransformer,
  })
  daysRequested: number;

  @Column({ type: 'varchar', default: RequestStatus.PENDING })
  status: RequestStatus;

  @Column({ default: false })
  hcmFiled: boolean;

  @Column({ type: 'varchar', length: 500, nullable: true })
  failureReason: string;

  @Column({ default: 0 })
  hcmRetryCount: number;

  // Lease/backoff timestamp (epoch ms) for the retry cron. While in the
  // future, the request is claimed by a worker or waiting for its next retry.
  @Column({ type: 'bigint', nullable: true })
  nextRetryAt: number | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
