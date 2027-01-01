import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { LeaveBalance } from '../entities/leave-balance.entity';
import { TimeOffRequest } from '../entities/time-off-request.entity';
import { SyncLog } from '../entities/sync-log.entity';
import { WebhookNonce } from '../entities/webhook-nonce.entity';
import { InitialSchema1735689600000 } from '../migrations/1735689600000-InitialSchema';
import { AddRequestIndexes1735689600001 } from '../migrations/1735689600001-AddRequestIndexes';
import { UseIntegerHalfDayUnits1735689600002 } from '../migrations/1735689600002-UseIntegerHalfDayUnits';
import { ConstrainRequestStatusAndFailureReason1735689600003 } from '../migrations/1735689600003-ConstrainRequestStatusAndFailureReason';
import { CreateWebhookNonceTable1735689600004 } from '../migrations/1735689600004-CreateWebhookNonceTable';

/**
 * Resolve the SQLite database location.
 *
 * - ":memory:" is passed through for ephemeral/test databases.
 * - DATABASE_PATH may be absolute or relative; relative paths are resolved
 *   against the project root (not the process CWD) so behavior is stable.
 * - The default lives at the project root rather than depending on CWD.
 */
export function resolveDatabasePath(configuredValue?: string): string {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const configured = configuredValue?.trim();
  if (configured === ':memory:') {
    return configured;
  }
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.resolve(projectRoot, configured);
  }
  return path.resolve(projectRoot, 'database.sqlite');
}

const SQLITE_BUSY_TIMEOUT_MS = 10_000;

export function buildTypeOrmOptions(
  config: ConfigService,
): TypeOrmModuleOptions {
  const database = resolveDatabasePath(config.get<string>('DATABASE_PATH'));
  const isDevelopment = config.get<string>('NODE_ENV') === 'development';
  const synchronize =
    isDevelopment && config.get<string>('DB_SYNCHRONIZE') !== 'false';

  if (database !== ':memory:') {
    fs.mkdirSync(path.dirname(database), { recursive: true });
  }

  return {
    type: 'better-sqlite3',
    database,
    // WAL lets readers proceed while a write transaction is active, and the
    // busy timeout makes writers wait instead of failing immediately with
    // SQLITE_BUSY. Keep HCM network calls outside DB transactions so locks are
    // held only for local reads/writes.
    enableWAL: true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
    prepareDatabase: (db: { pragma: (statement: string) => unknown }): void => {
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      db.pragma('synchronous = NORMAL');
    },
    entities: [LeaveBalance, TimeOffRequest, SyncLog, WebhookNonce],
    // Never auto-alter schema outside explicit development mode.
    synchronize,
    // Apply versioned migrations everywhere synchronize is disabled
    // (production, tests, and any environment without NODE_ENV=development).
    migrations: [
      InitialSchema1735689600000,
      AddRequestIndexes1735689600001,
      UseIntegerHalfDayUnits1735689600002,
      ConstrainRequestStatusAndFailureReason1735689600003,
      CreateWebhookNonceTable1735689600004,
    ],
    migrationsRun: !synchronize,
  };
}
