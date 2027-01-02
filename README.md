# Time-Off Management Service

A backend service that lets employees request time off and managers approve or reject it, while keeping leave balances accurate and consistent with an external HR/HCM system.

### The problem

Most organizations track leave in two places: an internal app employees use day to day, and an external HR/HCM system that is the official source of truth for balances.

That creates a few everyday problems:

- An employee can submit several requests that each look affordable, but together exceed their balance.
- Two managers can approve the same request at the same time, or an employee can click "submit" twice.
- The HR system can be slow or temporarily unavailable. Employees should not be blocked from requesting time off because of that.
- The HR system's balance can change between the time a request is submitted and the time it is approved.

### What this service does

- Shows an employee their cached leave balances and requests.
- Accepts time-off requests, cancelling them while they are still pending, and lets managers approve or reject them.
- Keeps balances in sync with the HR/HCM system through signed batch webhooks and manual refreshes.
- Protects against over-booking, duplicate submissions, concurrent approvals, and HR system outages.

### Why it was built this way

Think of it as a **reservation system**:

1. **Submitting a request reserves days locally.** The days are not deducted yet, but they are held so they cannot be promised to another request. The employee gets an instant answer without waiting for the HR system.
2. **Approval is the point of no return.** Before approving, the service checks the HR system's live balance. If the balance is still sufficient, the request is approved and the deduction is filed with the HR system.
3. **Rejecting or cancelling simply releases the hold.** No refund call to the HR system is needed.
4. **If the HR system is down during approval, the request is still approved locally.** A background job keeps retrying the filing until the HR system recovers. Because each filing carries a stable idempotency key, a retry can never deduct twice.
5. **If the HR system later reports a lower balance,** pending requests that no longer fit are failed automatically and their reserved days are released.

This gives employees fast feedback, keeps managers unblocked, and keeps balances consistent even when the HR system is unreliable.

---

## Key Features

- **Reserved-day accounting** so pending requests cannot collectively exceed the balance.
- **Three-point validation:** local check on submission, live HR balance check on approval, and final deduction filing.
- **Concurrency safety:** optimistic locking with retries and serialized local writes, so simultaneous requests cannot double-spend.
- **Graceful degradation:** approvals succeed locally when the HR system is unavailable; a cron worker files them later.
- **Dead-letter handling:** definitive HR rejections and exhausted retries are marked clearly for review instead of retrying forever.
- **Idempotency:** duplicate submissions and retried HR filings return the existing result rather than creating or deducting twice.
- **Secure by default:** role-based access, HMAC-signed webhooks with replay protection, rate limiting, request-size limits, security headers, and input validation.
- **Observability:** structured JSON logs and correlation IDs on every request.

---

### Tech stack

| Layer       | Technology                                    |
| ----------- | --------------------------------------------- |
| Framework   | NestJS (Node.js)                              |
| Database    | SQLite + TypeORM                              |
| Concurrency | Manual optimistic locking + serialized writes |
| Resilience  | Scheduled retry worker (@nestjs/schedule)     |
| Testing     | bun test + Supertest                          |

### Request lifecycle

```text
Employee submits request
  -> Local check: availableDays - reservedDays >= daysRequested?
  -> Increase reservedDays, save PENDING request
  -> Return immediately (no HR system call)

Manager approves
  -> Claim PENDING request as PROCESSING (only one approver wins)
  -> Fetch live balance from HR system
  -> Sufficient? File deduction (with Idempotency-Key = request id)
  -> Mark APPROVED, decrement availableDays and reservedDays
  -> If HR system is unavailable: mark APPROVED with hcmFiled = false,
     background worker retries the filing

Manager rejects / Employee cancels
  -> Release reservedDays, mark REJECTED or CANCELLED
```

### Core design decisions

**1. Approval-only deduction**

The HR system is debited only at approval. A pending request is an intent, not confirmed leave, so rejection and cancellation never require a reversal call to the HR system.

**2. Reserved days (local escrow)**

Every validation compares against `availableDays - reservedDays`, not `availableDays` alone. This prevents an employee from stacking individually valid requests into an invalid total.

**3. Three validation points**

- **Submission:** local balance check, no HR call.
- **Approval:** live HR balance re-fetch before filing.
- **Filing:** deduction posted to the HR system with a stable idempotency key.

**4. Optimistic locking and serialized writes**

Balance updates use `UPDATE ... WHERE version = :captured`. A version conflict triggers a retry with exponential backoff and jitter; exhausted contention returns `409 Conflict`, distinct from a `400 Bad Request` validation failure. Local mutations are also serialized through an in-process queue, which fits SQLite's single-writer model.

**5. Outbox-style HR filing and recovery**

When the HR system returns a transient failure (network error, timeout, `429`, `5xx`), the approval is saved locally with `hcmFiled = false`. A worker runs every minute, atomically leases unfiled requests, and retries with the same idempotency key. Definitive `4xx` responses and exhausted retries move the request to `DEAD_LETTER`. Stale `PROCESSING` requests left by a crash are also recovered.

**6. Balance sync with selective failures**

Batch webhooks and manual sync update cached balances and evaluate pending requests oldest-first. Requests that still fit remain pending; those that no longer fit are failed with `BALANCE_REDUCED_BY_HCM` and their reserved days are released.

**7. Idempotency and audit trail**

- Submitting the same request id / `Idempotency-Key` returns the existing record.
- Reusing an idempotency key for a different employee or location returns `409`.
- Every batch sync event is recorded in a sync log table.

**8. Security**

- HMAC-SHA256 webhook signatures verified over the raw request bytes with timing-safe comparison.
- Persistent nonce store rejects replays across restarts and multiple instances.
- Timestamps are accepted in seconds or milliseconds and must be within a five-minute window.
- Bearer tokens are signed with HMAC-SHA256 and carry an expiry.
- Identifier route parameters are bounded and character-validated.

### Data model

- **Leave balances:** per employee and location, tracking `availableDays`, `reservedDays`, and a version for optimistic locking.
- **Time-off requests:** status (`PENDING`, `PROCESSING`, `APPROVED`, `REJECTED`, `CANCELLED`, `FAILED`, `DEAD_LETTER`), requested days, HR filing state, retry metadata, and failure reason.
- **Sync logs:** audit history of batch and real-time balance syncs.
- **Webhook nonces:** shared replay-protection records with expiry.

---

## Getting Started

### Prerequisites

- [Bun](https://bun.sh) for installing dependencies, running the service, and running tests.

### Quickstart (mock HCM + service + demo tokens)

```bash
bun install
bun run quickstart
```

The quickstart script (`scripts/quickstart.ts`) is the fastest way to explore the API locally. It:

- Starts the mock HR/HCM server on `http://127.0.0.1:3001`.
- Starts the time-off service on `http://127.0.0.1:3000` using `quickstart.sqlite` (gitignored and kept separate from `database.sqlite`) with the versioned migrations applied.
- Seeds demo balances from the mock: `emp123/loc1 = 15` days and `emp456/loc1 = 5` days.
- Mints one-hour demo bearer tokens for `emp123` (employee), `mgr-1` (manager), and `admin-1` (admin).
- Prints ready-to-paste `export` lines and copy-paste curl examples.

Press `Ctrl+C` to stop both processes. Tokens expire after one hour; rerun `bun run quickstart` to mint fresh ones. Optional environment overrides: `PORT`, `HCM_MOCK_PORT`, `QUICKSTART_DB` (defaults to `quickstart.sqlite`), `AUTH_TOKEN_SECRET`, and `HCM_WEBHOOK_SECRET`. Delete `quickstart.sqlite` to start from a clean database.

### Copy-paste curl examples

In a second terminal, paste the `export` lines printed by the quickstart (or set the tokens manually). Then try the flows below:

```bash
export API_URL=http://127.0.0.1:3000
export EMPLOYEE_TOKEN="<token printed by quickstart>"
export MANAGER_TOKEN="<token printed by quickstart>"
export ADMIN_TOKEN="<token printed by quickstart>"
export HCM_WEBHOOK_SECRET="<webhook secret printed by quickstart>"
```

```bash
# Health check (no auth)
curl -s $API_URL/api/v1/health

# Employee balances (emp123, loc1 -> 15 days seeded from mock)
curl -s -H "Authorization: Bearer $EMPLOYEE_TOKEN" \
  $API_URL/api/v1/employees/emp123/balances

# Submit a 2-day request. Idempotency-Key makes retries safe; change the
# key (or omit it) to submit another request.
curl -s -X POST $API_URL/api/v1/employees/emp123/requests \
  -H "Authorization: Bearer $EMPLOYEE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-request-1" \
  -d '{"locationId":"loc1","days":2}'

# List emp123's requests (copy the returned request id for the next step)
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
```

Signed webhook example (replay-protected; uses the same raw body bytes for the signature and the request):

```bash
BODY='{"balances":[{"employeeId":"emp123","locationId":"loc1","balance":12}]}'
TS=$(date +%s)
NONCE="demo-nonce-$(date +%s%N)"
SIG=$(printf '%s.%s.%s' "$TS" "$NONCE" "$BODY" \
  | openssl dgst -sha256 -hmac "$HCM_WEBHOOK_SECRET" -hex | sed 's/^.* //')

curl -s -X POST $API_URL/api/v1/webhooks/hcm/balances \
  -H "Content-Type: application/json" \
  -H "x-hcm-signature: $SIG" \
  -H "x-hcm-timestamp: $TS" \
  -H "x-hcm-nonce: $NONCE" \
  -d "$BODY"
```

### Manual setup

#### 1. Start the mock HR/HCM server (local development only)

The mock simulates the external HR system, including balance lookups, deductions, idempotency, and failure modes. It binds to `127.0.0.1`, refuses to run with `NODE_ENV=production`, and requires explicit opt-in for local development:

```bash
HCM_MOCK_ALLOW_LOCAL=true bun hcm/hcm-mock.js
```

The test suite starts and stops its own mock automatically on an ephemeral loopback port.

#### 2. Configure environment variables

Required values are validated at startup; missing or invalid configuration fails fast.

```bash
export HCM_WEBHOOK_SECRET="your-strong-shared-secret"   # required
export AUTH_TOKEN_SECRET="your-auth-signing-secret"     # required
export HCM_BASE_URL="http://localhost:3001"             # required
export PORT="3000"                                      # optional, default 3000
export DATABASE_PATH="/absolute/path/database.sqlite"   # optional, defaults to project root
export HCM_CONNECT_TIMEOUT_MS="500"                     # optional
export HCM_READ_TIMEOUT_MS="1000"                       # optional
export BODY_SIZE_LIMIT="100kb"                          # optional, default 100kb
export CORS_ORIGINS="https://app.example.com"           # optional, comma-separated allowlist
```

API tokens are HTTP Bearer tokens signed with HMAC-SHA256 using `AUTH_TOKEN_SECRET`. Mint tokens with `signAuthToken({ employeeId, role }, secret)` from `src/auth/token.util.ts`. Roles are `employee`, `manager`, and `admin`; tokens include an expiry (default one hour).

#### 3. Start the service

```bash
bun run start
```

The API is served at `http://localhost:3000` with versioned routes under `/api/v1` (for example `/api/v1/employees/:id/balances`). Responses include Helmet security headers, requests are rate-limited (with stricter limits on webhook and approval endpoints), and request bodies are capped at `BODY_SIZE_LIMIT`.

---

## Authentication & Authorization

All endpoints except the HMAC-authenticated HR webhook require an `Authorization: Bearer <token>` header.

| Role       | Access                                                                                                                         |
| :--------- | :----------------------------------------------------------------------------------------------------------------------------- |
| `employee` | Only their own balances, requests, submissions, and cancellations. Ownership is enforced by employee id and request ownership. |
| `manager`  | Read employee records and approve or reject requests.                                                                          |
| `admin`    | All manager actions plus manual HR balance sync.                                                                               |

Missing, invalid, or expired tokens receive `401 Unauthorized`. Insufficient roles or cross-employee access receive `403 Forbidden`.

---

## API Reference

All routes below are prefixed with `/api/v1`.

### Employee endpoints

| Method     | Path                                 | Description                                                       |
| :--------- | :----------------------------------- | :---------------------------------------------------------------- |
| **GET**    | `/employees/:id/balances`            | Return cached balances for the employee.                          |
| **GET**    | `/employees/:id/requests`            | List the employee's requests, newest first.                       |
| **POST**   | `/employees/:id/requests`            | Submit a request. Runs the local balance check and reserves days. |
| **DELETE** | `/employees/:id/requests/:requestId` | Cancel a `PENDING` request and release its reserved days.         |

**POST `/employees/:id/requests` body:**

```json
{
  "locationId": "string",
  "days": 0.5
}
```

`days` must be a whole or half-day increment. An optional `Idempotency-Key` header (or `requestId` body field) makes submission safe to retry.

### Manager endpoints

| Method    | Path                    | Description                                                                |
| :-------- | :---------------------- | :------------------------------------------------------------------------- |
| **PATCH** | `/requests/:id/approve` | Re-check the live HR balance, file the deduction, and approve the request. |
| **PATCH** | `/requests/:id/reject`  | Reject a pending request and release reserved days.                        |

### System endpoints

| Method   | Path                                        | Description                                                             |
| :------- | :------------------------------------------ | :---------------------------------------------------------------------- |
| **POST** | `/webhooks/hcm/balances`                    | Receive a batch balance sync from the HR system. Requires HMAC headers. |
| **POST** | `/sync/employees/:id/locations/:locationId` | Admin-only real-time balance refresh from the HR system.                |

### Webhook authentication

Every request to `POST /webhooks/hcm/balances` must include:

| Header            | Description                                                                               |
| :---------------- | :---------------------------------------------------------------------------------------- |
| `x-hcm-signature` | Hex-encoded HMAC-SHA256 of `${timestamp}.${nonce}.${rawBody}` using `HCM_WEBHOOK_SECRET`. |
| `x-hcm-timestamp` | Unix epoch timestamp in seconds or milliseconds, within five minutes of server time.      |
| `x-hcm-nonce`     | Unique value per request (8–200 characters); reused nonces are rejected.                  |

Signatures are checked against the exact raw request bytes with a timing-safe comparison. Missing, invalid, expired, or replayed requests receive `401 Unauthorized`.

---

## Failure Behaviour at a Glance

| Situation                                                              | What happens                                                                                                             |
| :--------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| Request exceeds local effective balance                                | `400 Bad Request`, nothing written.                                                                                      |
| Concurrent requests compete for the same days                          | Serialized/optimistic handling lets only affordable requests succeed; contention exhaustion returns `409`.               |
| Two managers approve the same request                                  | One wins; the other receives `409`, and the HR system is debited once.                                                   |
| HR system is slow, times out, or returns `5xx` during approval         | Request is approved locally with `hcmFiled = false`; the worker retries filing with the same idempotency key.            |
| HR system returns a definitive `4xx`                                   | The approval or filing fails, reserved days are released, and the request carries a clear failure reason.                |
| Balance drops after a request was submitted                            | Pending requests that no longer fit are failed and their reserved days released; requests that still fit remain pending. |
| Worker exhausts retries or the HR system definitively rejects a filing | Request moves to `DEAD_LETTER` for manual review.                                                                        |

---

## Testing

The project has **38 automated tests** across five files:

- **17 unit tests** covering DTO validation, idempotent parsing, safe-id route validation, balance accounting, optimistic-locking contention, HR retry/error handling, manual sync, and the background retry worker.
- **21 end-to-end tests** against a real HTTP app and mock HR server, covering the full lifecycle, concurrency, selective webhook failures, resilience and timeouts, cancellation, authentication/authorization/ownership, and webhook signature/replay protection.

Run everything:

```bash
bun test                # all unit and e2e tests
bun test src            # unit tests only
bun run test:e2e        # end-to-end tests only
```

Additional checks:

```bash
bunx tsc --noEmit       # type-check
bun run lint            # lint
```

---

## Project Structure

```text
src/
  auth/            Bearer token verification, roles, ownership
  config/          Startup environment validation
  database/        TypeORM/SQLite configuration and migrations
  dto/             Request payload validation and safe route IDs
  entities/        Balance, request, sync log, webhook nonce
  migrations/      Versioned schema changes
  observability/   Correlation IDs and structured logging
  time-off.*       Core service, controller, and tests
hcm/
  hcm-mock.js      Local/test HR system simulator
scripts/
  quickstart.ts    Starts mock + service, mints demo tokens, prints curls
test/
  time-off.e2e.spec.ts   End-to-end suite
```

---
