#!/usr/bin/env bun
/**
 * Local development quickstart.
 *
 * Starts the mock HR/HCM server and the time-off service, waits for both to be
 * healthy, seeds demo balances from the mock, mints demo bearer tokens, and
 * prints copy-paste curl examples.
 *
 * Usage: bun run quickstart
 * Stop:  Ctrl+C (stops both child processes)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { signAuthToken } from '../src/auth/token.util';

const ROOT = path.resolve(__dirname, '..');

const HCM_PORT = process.env.HCM_MOCK_PORT ?? '3001';
const PORT = process.env.PORT ?? '3000';
const AUTH_SECRET =
  process.env.AUTH_TOKEN_SECRET ?? 'quickstart-auth-token-secret';
const WEBHOOK_SECRET =
  process.env.HCM_WEBHOOK_SECRET ?? 'quickstart-webhook-secret';
const DATABASE_PATH = process.env.QUICKSTART_DB ?? 'quickstart.sqlite';
const API_URL = `http://127.0.0.1:${PORT}`;
const HCM_URL = `http://127.0.0.1:${HCM_PORT}`;

const children: ChildProcess[] = [];
let shuttingDown = false;

function startProcess(name: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    detached: true,
  });
  child.on('exit', (code, signal) => {
    if (!shuttingDown && code !== 0 && code !== null) {
      console.error(
        `[quickstart] ${name} exited unexpectedly (code=${code}, signal=${signal ?? 'none'})`,
      );
      shutdown(code);
    }
  });
  children.push(child);
  return child;
}

function stopChildren() {
  for (const child of children) {
    if (child.pid === undefined || child.killed) continue;
    try {
      // Negative PID signals the whole process group (nest spawns a child).
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
    }
  }
}

function shutdown(code = 0): never {
  if (shuttingDown) process.exit(code);
  shuttingDown = true;
  stopChildren();
  setTimeout(() => process.exit(code), 100).unref();
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('exit', () => stopChildren());

async function waitFor(
  label: string,
  url: string,
  child: ChildProcess,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  while (Date.now() < deadline) {
    if (exited) throw new Error(`${label} exited before becoming ready`);
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(250);
  }
  throw new Error(`${label} did not become ready at ${url}`);
}

async function seedBalance(adminToken: string, employeeId: string, loc: string) {
  const res = await fetch(
    `${API_URL}/api/v1/sync/employees/${employeeId}/locations/${loc}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    },
  );
  if (!res.ok) {
    console.warn(
      `[quickstart] warning: could not seed ${employeeId}/${loc} (HTTP ${res.status})`,
    );
  }
}

async function main() {
  console.log('[quickstart] starting mock HCM on', HCM_URL);
  const hcm = startProcess('hcm-mock', ['hcm/hcm-mock.js'], {
    NODE_ENV: 'development',
    HCM_MOCK_ALLOW_LOCAL: 'true',
    HCM_MOCK_PORT: HCM_PORT,
  });
  await waitFor(
    'hcm-mock',
    `${HCM_URL}/balances/quickstart/probe`,
    hcm,
    15_000,
  );

  console.log('[quickstart] starting time-off service on', API_URL);
  const service = startProcess('service', ['run', 'start'], {
    NODE_ENV: 'development',
    // Use the versioned migrations instead of schema synchronization so the
    // local schema matches production.
    DB_SYNCHRONIZE: 'false',
    DATABASE_PATH,
    PORT,
    HCM_BASE_URL: HCM_URL,
    AUTH_TOKEN_SECRET: AUTH_SECRET,
    HCM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  await waitFor('service', `${API_URL}/api/v1/health`, service, 60_000);

  const employeeToken = signAuthToken(
    { employeeId: 'emp123', role: 'employee' },
    AUTH_SECRET,
  );
  const managerToken = signAuthToken(
    { employeeId: 'mgr-1', role: 'manager' },
    AUTH_SECRET,
  );
  const adminToken = signAuthToken(
    { employeeId: 'admin-1', role: 'admin' },
    AUTH_SECRET,
  );

  // Copy the seeded balances from the mock HCM into the service cache.
  await seedBalance(adminToken, 'emp123', 'loc1');
  await seedBalance(adminToken, 'emp456', 'loc1');

  console.log(`
====================================================================
Quickstart ready
  API:      ${API_URL}/api/v1
  HCM mock: ${HCM_URL}
  Database: ${DATABASE_PATH}

Paste these exports into another terminal, then try the curls below.

export API_URL=${API_URL}
export EMPLOYEE_TOKEN=${employeeToken}
export MANAGER_TOKEN=${managerToken}
export ADMIN_TOKEN=${adminToken}
export HCM_WEBHOOK_SECRET=${WEBHOOK_SECRET}
--------------------------------------------------------------------
# Health check (no auth)
curl -s $API_URL/api/v1/health

# Employee balances (emp123, loc1 -> 15 days seeded from mock)
curl -s -H "Authorization: Bearer $EMPLOYEE_TOKEN" \
  $API_URL/api/v1/employees/emp123/balances

# Submit a 2-day request (idempotent; change the key to submit another)
curl -s -X POST $API_URL/api/v1/employees/emp123/requests \
  -H "Authorization: Bearer $EMPLOYEE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-request-1" \
  -d '{"locationId":"loc1","days":2}'

# List emp123's requests (copy the returned id for approval)
curl -s -H "Authorization: Bearer $EMPLOYEE_TOKEN" \
  $API_URL/api/v1/employees/emp123/requests

# Approve a pending request as manager (replace REQUEST_ID)
curl -s -X PATCH $API_URL/api/v1/requests/REQUEST_ID/approve \
  -H "Authorization: Bearer $MANAGER_TOKEN"

# Reject a pending request as manager (replace REQUEST_ID)
curl -s -X PATCH $API_URL/api/v1/requests/REQUEST_ID/reject \
  -H "Authorization: Bearer $MANAGER_TOKEN"

# Cancel your own pending request (replace REQUEST_ID)
curl -s -X DELETE $API_URL/api/v1/employees/emp123/requests/REQUEST_ID \
  -H "Authorization: Bearer $EMPLOYEE_TOKEN"

# Admin: refresh emp123/loc1 balance from the mock HCM
curl -s -X POST $API_URL/api/v1/sync/employees/emp123/locations/loc1 \
  -H "Authorization: Bearer $ADMIN_TOKEN"
====================================================================
Press Ctrl+C to stop the mock HCM and service.
`);
}

main().catch((error: unknown) => {
  console.error(
    `[quickstart] failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  shutdown(1);
});
