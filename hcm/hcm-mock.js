const express = require('express');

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
  const app = createHcmMock();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, () => resolve(server));
    server.on('error', reject);
  });
}

if (require.main === module) {
  startHcmMock().then(() =>
    console.log('HCM Mock Server running on port', process.env.HCM_MOCK_PORT || 3001),
  );
}

module.exports = { createHcmMock, startHcmMock };
