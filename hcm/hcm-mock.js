/**
 * Development/test-only HCM mock.
 *
 * This file lives outside src/ and is not part of the NestJS production build.
 * Never deploy or run it in production. It binds to loopback only and refuses
 * to start unless NODE_ENV=test or HCM_MOCK_ALLOW_LOCAL=true is set.
 */
const express = require('express');

const HCM_MOCK_HOST = '127.0.0.1';

function assertAllowedToStart() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('HCM mock refuses to start when NODE_ENV=production');
  }
  if (
    process.env.NODE_ENV !== 'test' &&
    process.env.HCM_MOCK_ALLOW_LOCAL !== 'true'
  ) {
    throw new Error(
      'HCM mock is test-only. Set NODE_ENV=test or HCM_MOCK_ALLOW_LOCAL=true for local development.',
    );
  }
}

function createHcmMock() {
  const app = express();
  app.use(express.json());

  // In-memory "Source of Truth"
  let hcmBalances = {
    emp123_loc1: { balance: 15 },
    emp456_loc1: { balance: 5 },
  };

  let config = { forceErrorCode: null, delay: 0 };

  // Idempotency-Key -> last successful response. Replays do not deduct again.
  const idempotencyStore = new Map();

  const getKey = (id, loc) => `${id}_${loc}`;

  app.get('/balances/:empId/:locId', (req, res) => {
    if (config.forceErrorCode)
      return res.status(config.forceErrorCode).json({ error: 'HCM Error' });

    const key = `${req.params.empId}_${req.params.locId}`;
    // If we have a seeded balance, use it. Otherwise, default to 10 for tests.
    const data = hcmBalances[key] || { balance: 10 };

    const timeout = config.delay || 0;
    setTimeout(() => res.json(data), timeout);
  });

  app.post('/time-off', (req, res) => {
    // TRD 7.3: Handle simulated HCM errors
    if (config.forceErrorCode) {
      return res
        .status(config.forceErrorCode)
        .json({ error: 'HCM System Error' });
    }

    const { employeeId, locationId, days } = req.body;
    const idempotencyKey = req.get('Idempotency-Key') || req.body.requestId;

    if (idempotencyKey && idempotencyStore.has(idempotencyKey)) {
      const cached = idempotencyStore.get(idempotencyKey);
      return res.status(cached.status).json(cached.body);
    }

    const key = getKey(employeeId, locationId);

    // Auto-initialize balance if not present (defensive for tests)
    if (!hcmBalances[key]) {
      hcmBalances[key] = { balance: 10 };
    }

    if (hcmBalances[key].balance < days) {
      return res.status(400).json({ error: 'Insufficient HCM balance' });
    }

    hcmBalances[key].balance -= days;

    const responseBody = { success: true, newBalance: hcmBalances[key].balance };
    if (idempotencyKey) {
      idempotencyStore.set(idempotencyKey, { status: 200, body: responseBody });
    }
    res.json(responseBody);
  });

  // Admin endpoint for the test suite to manipulate HCM behavior.
  app.post('/__admin/configure', (req, res) => {
    if (req.body.reset) {
      hcmBalances = {};
      idempotencyStore.clear();
    }

    // Allow tests to seed balances directly in the mock
    if (req.body.balances) {
      req.body.balances.forEach((b) => {
        hcmBalances[getKey(b.employeeId, b.locationId)] = { balance: b.balance };
      });
    }

    config = {
      forceErrorCode:
        req.body.forceErrorCode !== undefined ? req.body.forceErrorCode : null,
      delay: req.body.forceDelay ?? req.body.delay ?? 0,
    };

    res.json({ message: 'Mock configured', config, hcmBalances });
  });

  return app;
}

function startHcmMock(port = Number(process.env.HCM_MOCK_PORT) || 3001) {
  assertAllowedToStart();
  const app = createHcmMock();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, HCM_MOCK_HOST, () => resolve(server));
    server.on('error', reject);
  });
}

if (require.main === module) {
  startHcmMock()
    .then((server) => {
      const address = server.address();
      const port =
        address && typeof address === 'object'
          ? address.port
          : process.env.HCM_MOCK_PORT || 3001;
      console.log(`HCM Mock Server running on http://${HCM_MOCK_HOST}:${port}`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { createHcmMock, startHcmMock, HCM_MOCK_HOST };
