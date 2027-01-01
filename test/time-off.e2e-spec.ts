import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
const request = require('supertest');
import { RequestStatus } from '../src/entities/time-off-request.entity';
import { TimeOffService } from '../src/time-off.service';
import { DataSource } from 'typeorm';
import axios from 'axios';
import { signAuthToken } from '../src/auth/token.util';

const { startHcmMock } = require('../hcm/hcm-mock') as {
  startHcmMock: (port?: number) => Promise<any>;
};

const AUTH_TOKEN_SECRET = 'test-auth-token-secret';
process.env.AUTH_TOKEN_SECRET = AUTH_TOKEN_SECRET;

function auth(
  employeeId: string,
  role: 'employee' | 'manager' | 'admin' = 'employee',
) {
  return {
    Authorization: `Bearer ${signAuthToken(
      { employeeId, role },
      AUTH_TOKEN_SECRET,
    )}`,
  };
}
const managerAuth = auth('manager-1', 'manager');
const adminAuth = auth('admin-1', 'admin');

const WEBHOOK_SECRET = 'test-webhook-secret';
process.env.HCM_WEBHOOK_SECRET = WEBHOOK_SECRET;
let webhookNonceCounter = 0;

function signedWebhook(appInstance: INestApplication, payload: unknown) {
  const raw = JSON.stringify(payload);
  const timestamp = Date.now().toString();
  const nonce = `test-nonce-${timestamp}-${++webhookNonceCounter}-${Math.random()
    .toString(36)
    .slice(2)}`;
  const signature = require('crypto')
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.${nonce}.${raw}`)
    .digest('hex');

  return request(appInstance.getHttpServer())
    .post('/api/v1/webhooks/hcm/balances')
    .set('Content-Type', 'application/json')
    .set('x-hcm-signature', signature)
    .set('x-hcm-timestamp', timestamp)
    .set('x-hcm-nonce', nonce)
    .send(raw);
}

describe('Time-Off Microservice Rigorous Test Suite', () => {
  let app: INestApplication;
  let service: TimeOffService;
  let dataSource: DataSource;
  let hcmServer: any;
  let HCM_MOCK_URL = 'http://127.0.0.1:3001';

  beforeAll(async () => {
    // Isolate e2e runs from the real database file: use an ephemeral in-memory
    // SQLite database so cleanup can never touch the shared database.sqlite.
    process.env.DATABASE_PATH = ':memory:';
    process.env.NODE_ENV = 'test';

    // Start the HCM mock on an ephemeral port for this test run.
    hcmServer = await startHcmMock(0);
    const address = hcmServer.address();
    const hcmPort = address && typeof address === 'object' ? address.port : 3001;
    HCM_MOCK_URL = `http://127.0.0.1:${hcmPort}`;
    process.env.HCM_BASE_URL = HCM_MOCK_URL;

    // Load AppModule only after the test environment and mock URL are set;
    // ConfigModule validates env eagerly when the module is imported.
    const { AppModule } = require('../src/app.module') as typeof import('../src/app.module');
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe());
    await app.init();

    service = app.get(TimeOffService);
    dataSource = app.get(DataSource);
    if (dataSource.options.database !== ':memory:') {
      throw new Error('E2E tests must run against a dedicated in-memory database');
    }
  });

  beforeEach(async () => {
    await axios.post(`${HCM_MOCK_URL}/__admin/configure`, {
      forceErrorCode: null,
      forceDelay: 0,
      reset: true,
    });
    const entities = dataSource.entityMetadatas;
    for (const entity of entities) {
      const repository = dataSource.getRepository(entity.name);
      await repository.clear();
    }
  });

  describe('1. Balance & Request Lifecycle (TRD 7.3)', () => {
    it('should handle the full happy path: Sync -> Submit -> Approve', async () => {
      const empId = 'lifecycle_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      }).expect(201);
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 4 })
        .expect(201);
      const approval = await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/approve`)
        .set(managerAuth)
        .expect(200);
      expect(approval.body.status).toBe(RequestStatus.APPROVED);
      expect(approval.body.hcmFiled).toBe(true);
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body).toHaveLength(1);
      expect(balance.body[0].availableDays).toBe(6);
      expect(balance.body[0].reservedDays).toBe(0);
    });

    it('should reject submission if local effective balance is insufficient', async () => {
      await signedWebhook(app, {
        balances: [
          { employeeId: 'fail_user', locationId: 'loc1', balance: 10 },
        ],
      });
      await request(app.getHttpServer())
        .post('/api/v1/employees/fail_user/requests')
        .set(auth('fail_user'))
        .send({ locationId: 'loc1', days: 50 })
        .expect(400);
    });
  });

  describe('2. Concurrency Control (TRD 3.1 & 4.3)', () => {
    it('should prevent double-spending via simultaneous requests (Optimistic Locking)', async () => {
      const empId = 'race_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const req1 = request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 6 });
      const req2 = request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 6 });
      const [res1, res2] = await Promise.all([req1, req2]);
      const statuses = [res1.status, res2.status].sort();
      expect(statuses).toEqual([201, 400]);
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].reservedDays).toBe(6);
      expect(balance.body[0].reservedDays).toBeLessThanOrEqual(
        balance.body[0].availableDays,
      );
    });
  });

  describe('3. Defensive HCM Sync Edge Cases (TRD 4.5 & 7.3)', () => {
    it('should auto-fail PENDING requests if Batch Sync reduces balance', async () => {
      const empId = 'defensive_sync_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 8 });
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 5 }],
      });
      const requests = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId));
      expect(requests.body.find((r: any) => r.id === sub.body.id).status).toBe(
        RequestStatus.FAILED,
      );
      expect(
        requests.body.find((r: any) => r.id === sub.body.id).failureReason,
      ).toBe('BALANCE_REDUCED_BY_HCM');
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].availableDays).toBe(5);
      expect(balance.body[0].reservedDays).toBe(0);
    });
  });

  describe('4. Resilience & Unavailability (TRD 4.6)', () => {
    it('should implement Optimistic Approval when HCM returns 500', async () => {
      const empId = 'resilience_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 3 });
      await axios.post(`${HCM_MOCK_URL}/__admin/configure`, {
        forceErrorCode: 500,
      });
      const approval = await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/approve`)
        .set(managerAuth)
        .expect(200);
      expect(approval.body.status).toBe(RequestStatus.APPROVED);
      expect(approval.body.hcmFiled).toBe(false);
    });
  });

  describe('5. Unit — Balance Calculation Logic (TRD 7.2)', () => {
    it('should compute effective balance as availableDays minus reservedDays', async () => {
      const empId = 'unit_balance_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 3 });
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].availableDays).toBe(10);
      expect(balance.body[0].reservedDays).toBe(3);
      await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 8 })
        .expect(400);
    });
  });

  describe('6. Request Lifecycle — Cancellation & Rejection (TRD 7.3)', () => {
    it('should restore reservedDays when a PENDING request is cancelled', async () => {
      const empId = 'cancel_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 4 });
      await request(app.getHttpServer())
        .delete(`/api/v1/employees/${empId}/requests/${sub.body.id}`)
        .set(auth(empId))
        .expect(200);
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].reservedDays).toBe(0);
    });
  });

  describe('7. Layer 2 — Approval Blocked by Real-Time HCM Re-fetch (TRD 4.4)', () => {
    it('should block approval when HCM live balance is lower than days requested', async () => {
      const empId = 'layer2_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 8 });
      // Drop HCM balance behind the scenes
      await axios.post(`${HCM_MOCK_URL}/__admin/configure`, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 5 }],
      });
      const approval = await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/approve`)
        .set(managerAuth)
        .expect(400);
      expect(approval.body.message).toContain('HCM balance insufficient');
      const requests = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .expect(200);
      expect(requests.body[0].status).toBe(RequestStatus.FAILED);
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].reservedDays).toBe(0);
    });
  });

  describe('8. selective fail only requests that breach the new balance', () => {
    it('should selectively fail breach requests', async () => {
      const empId = 'selective_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub1 = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 3 });
      const sub2 = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 6 });
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 4 }],
      });
      const reqs = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId));
      expect(reqs.body.find((r: any) => r.id === sub1.body.id).status).toBe(
        RequestStatus.PENDING,
      );
      expect(reqs.body.find((r: any) => r.id === sub2.body.id).status).toBe(
        RequestStatus.FAILED,
      );
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].availableDays).toBe(4);
      expect(balance.body[0].reservedDays).toBe(3);
    });
  });

  describe('9. HCM Mock — Additional Error Scenarios (TRD 7.3)', () => {
    it('should treat HCM timeout same as 500', async () => {
      const empId = 'timeout_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 2 });
      await axios.post(`${HCM_MOCK_URL}/__admin/configure`, {
        forceDelay: 2000,
      }); // Simulate slow network
      const approval = await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/approve`)
        .set(managerAuth)
        .expect(200);
      expect(approval.body.status).toBe(RequestStatus.APPROVED);
      expect(approval.body.hcmFiled).toBe(false);
    }, 15000);
  });

  describe('10. Concurrency — Serialized Submissions (TRD 3.1 & 4.3)', () => {
    it('should serialize concurrent submissions without double-spending', async () => {
      const empId = 'concurrent_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 100 }],
      });
      const requests = Array.from({ length: 15 }, () =>
        request(app.getHttpServer())
          .post(`/api/v1/employees/${empId}/requests`)
          .set(auth(empId))
          .send({ locationId: 'loc1', days: 1 }),
      );
      const results = await Promise.all(requests);
      expect(results.every((r) => r.status === 201)).toBe(true);
      const balance = await request(app.getHttpServer())
        .get(`/api/v1/employees/${empId}/balances`)
        .set(auth(empId))
        .expect(200);
      expect(balance.body[0].reservedDays).toBe(15);
      expect(balance.body[0].availableDays).toBe(100);
    });
  });

  describe('11. Webhook Authentication & Replay Protection', () => {
    const makeSignedRequest = (
      payload: unknown,
      opts: { timestamp?: number; nonce?: string } = {},
    ) => {
      const raw = JSON.stringify(payload);
      const timestamp = String(opts.timestamp ?? Date.now());
      const nonce =
        opts.nonce ??
        `security-nonce-${timestamp}-${Math.random().toString(36).slice(2)}`;
      const signature = require('crypto')
        .createHmac('sha256', WEBHOOK_SECRET)
        .update(`${timestamp}.${nonce}.${raw}`)
        .digest('hex');
      return {
        raw,
        timestamp,
        nonce,
        signature,
        send: () =>
          request(app.getHttpServer())
            .post('/api/v1/webhooks/hcm/balances')
            .set('Content-Type', 'application/json')
            .set('x-hcm-signature', signature)
            .set('x-hcm-timestamp', timestamp)
            .set('x-hcm-nonce', nonce)
            .send(raw),
      };
    };

    it('should reject requests with no signature headers', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/webhooks/hcm/balances')
        .send({
          balances: [
            { employeeId: 'unsigned', locationId: 'loc1', balance: 99 },
          ],
        })
        .expect(401);
    });

    it('should reject requests with an invalid signature', async () => {
      const req = makeSignedRequest({
        balances: [{ employeeId: 'bad_sig', locationId: 'loc1', balance: 99 }],
      });
      await request(app.getHttpServer())
        .post('/api/v1/webhooks/hcm/balances')
        .set('Content-Type', 'application/json')
        .set('x-hcm-signature', '0'.repeat(64))
        .set('x-hcm-timestamp', req.timestamp)
        .set('x-hcm-nonce', req.nonce)
        .send(req.raw)
        .expect(401);
    });

    it('should reject a replayed signed request', async () => {
      const req = makeSignedRequest(
        {
          balances: [{ employeeId: 'replay', locationId: 'loc1', balance: 5 }],
        },
        { nonce: 'replay-nonce-12345678' },
      );
      await req.send().expect(201);
      await req.send().expect(401);
    });

    it('should reject a timestamp outside the replay window', async () => {
      const req = makeSignedRequest(
        {
          balances: [{ employeeId: 'stale', locationId: 'loc1', balance: 5 }],
        },
        { timestamp: Date.now() - 10 * 60 * 1000 },
      );
      await req.send().expect(401);
    });
  });

  describe('12. Authentication, Authorization & Ownership', () => {
    it('should reject unauthenticated access to protected endpoints', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/employees/some_user/balances')
        .expect(401);
      await request(app.getHttpServer())
        .post('/api/v1/employees/some_user/requests')
        .send({ locationId: 'loc1', days: 1 })
        .expect(401);
    });

    it('should reject expired or invalid tokens', async () => {
      const expired = signAuthToken(
        { employeeId: 'expired_user', role: 'employee' },
        AUTH_TOKEN_SECRET,
        -10,
      );
      await request(app.getHttpServer())
        .get('/api/v1/employees/expired_user/balances')
        .set('Authorization', `Bearer ${expired}`)
        .expect(401);
      await request(app.getHttpServer())
        .get('/api/v1/employees/expired_user/balances')
        .set('Authorization', 'Bearer not-a-real-token')
        .expect(401);
    });

    it('should prevent an employee from reading another employee records', async () => {
      const victim = 'victim_user';
      await signedWebhook(app, {
        balances: [{ employeeId: victim, locationId: 'loc1', balance: 10 }],
      });
      await request(app.getHttpServer())
        .get(`/api/v1/employees/${victim}/balances`)
        .set(auth('attacker_user'))
        .expect(403);
      await request(app.getHttpServer())
        .get(`/api/v1/employees/${victim}/requests`)
        .set(auth('attacker_user'))
        .expect(403);
    });

    it('should prevent an employee from cancelling another employee request', async () => {
      const victim = 'cancel_victim';
      await signedWebhook(app, {
        balances: [{ employeeId: victim, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${victim}/requests`)
        .set(auth(victim))
        .send({ locationId: 'loc1', days: 2 })
        .expect(201);

      // Wrong employee id in the path
      await request(app.getHttpServer())
        .delete(`/api/v1/employees/${victim}/requests/${sub.body.id}`)
        .set(auth('cancel_attacker'))
        .expect(403);

      // Own employee id in the path, but someone else's request id
      await request(app.getHttpServer())
        .delete(`/api/v1/employees/cancel_attacker/requests/${sub.body.id}`)
        .set(auth('cancel_attacker'))
        .expect(403);
    });

    it('should require manager or admin role to approve or reject', async () => {
      const empId = 'approval_user';
      await signedWebhook(app, {
        balances: [{ employeeId: empId, locationId: 'loc1', balance: 10 }],
      });
      const sub = await request(app.getHttpServer())
        .post(`/api/v1/employees/${empId}/requests`)
        .set(auth(empId))
        .send({ locationId: 'loc1', days: 2 })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/approve`)
        .set(auth(empId))
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/api/v1/requests/${sub.body.id}/reject`)
        .set(auth(empId))
        .expect(403);
    });

    it('should require admin role for manual sync', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/sync/employees/sync_user/locations/loc1')
        .set(managerAuth)
        .expect(403);
      await request(app.getHttpServer())
        .post('/api/v1/sync/employees/sync_user/locations/loc1')
        .set(adminAuth)
        .expect(201);
    });
  });

  afterAll(async () => {
    await app.close();
    if (hcmServer) {
      await new Promise<void>((resolve, reject) => {
        hcmServer.close((error: Error | undefined) =>
          error ? reject(error) : resolve(),
        );
      });
    }
  });
});
