import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  VersionColumn,
  Unique,
  Check,
} from 'typeorm';
import { halfDayUnitsTransformer } from './half-day.transformer';

@Entity()
@Unique(['employeeId', 'locationId'])
@Check(
  'CHK_leave_balance_available_half_days',
  '"availableHalfDays" >= 0 AND "availableHalfDays" = CAST("availableHalfDays" AS INTEGER)',
)
@Check(
  'CHK_leave_balance_reserved_half_days',
  '"reservedHalfDays" >= 0 AND "reservedHalfDays" <= "availableHalfDays" AND "reservedHalfDays" = CAST("reservedHalfDays" AS INTEGER)',
)
export class LeaveBalance {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  employeeId: string;

  @Column()
  locationId: string;

  @Column({
    name: 'availableHalfDays',
    type: 'integer',
    default: 0,
    transformer: halfDayUnitsTransformer,
  })
  availableDays: number;

  @Column({
    name: 'reservedHalfDays',
    type: 'integer',
    default: 0,
    transformer: halfDayUnitsTransformer,
  })
  reservedDays: number;

  @Column({ type: 'datetime', nullable: true })
  lastSyncedAt: Date;

  @VersionColumn() // This is critical for the Concurrency test
  version: number;
}
