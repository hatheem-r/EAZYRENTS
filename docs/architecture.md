# EazyRents architecture

How the API keeps a vehicle's calendar correct under concurrency, and how the rest of the backend is put together. For setup and the API reference, see the [README](../README.md).

## Layers

Layered architecture with strict responsibilities — routes define URLs, controllers translate HTTP, services own business logic, and a single db module owns the connection pool. Controllers never touch the database; services never touch `req`/`res`.

```mermaid
flowchart LR
    C[Client] --> R[Routes<br/><i>URL definitions, validation</i>]
    R --> CT[Controllers<br/><i>HTTP in/out</i>]
    CT --> S[Services<br/><i>business logic, transactions</i>]
    S --> DB[(PostgreSQL<br/><i>constraints as referee</i>)]
    M[Middleware<br/>auth · validate · rate limit · errors] -.-> R
    J[Cron jobs<br/>booking lifecycle] --> DB
```

Cross-cutting concerns live in middleware: JWT verification (`requireAuth`), role checks (`requireRole`), zod validation, rate limiting on auth routes, and a single global error handler that logs details server-side while returning generic messages to clients.

## Data model

```mermaid
erDiagram
    users ||--o{ vehicles : "hosts"
    users ||--o{ bookings : "rents"
    vehicles ||--o{ bookings : "booked as"
    vehicles ||--o{ availability_blocks : "blocked by"
    vehicles ||--o{ vehicle_photos : "shown in"
    bookings ||--o{ extension_requests : "extended via"
    users ||--o{ audit_log : "acts in"

    users {
        uuid id PK
        citext email UK
        text password_hash
        text name
        text role "host | renter | admin (CHECK)"
        timestamptz created_at
    }
    vehicles {
        uuid id PK
        uuid host_id FK "ON DELETE RESTRICT"
        text type "CHECK enum"
        text make
        text model
        numeric price_per_day "CHECK > 0"
        text city "CHECK length"
        text status "active | removed (soft delete)"
        timestamptz created_at
    }
    bookings {
        uuid id PK
        uuid vehicle_id FK
        uuid renter_id FK
        tstzrange period "EXCLUDE overlap per vehicle"
        text status "pending..cancelled (CHECK)"
        numeric total_amount "CHECK >= 0"
        text idempotency_key "UNIQUE per renter, nullable"
        text idempotency_request_hash "sha256 of the first request"
        timestamptz created_at
    }
    availability_blocks {
        uuid id PK
        uuid vehicle_id FK
        tstzrange period "EXCLUDE overlap per vehicle"
        text reason
        timestamptz created_at
    }
    vehicle_photos {
        uuid id PK
        uuid vehicle_id FK
        text url UK "one file, one row"
        timestamptz created_at
    }
    extension_requests {
        uuid id PK
        uuid booking_id FK
        timestamptz requested_end
        text status "pending | approved | rejected (one pending per booking)"
        timestamptz created_at
        timestamptz decided_at
    }
    audit_log {
        bigint id PK "IDENTITY, append-only"
        uuid actor_id FK "nullable (system events)"
        text action "noun.verb convention"
        text entity_type
        uuid entity_id
        jsonb details
        timestamptz created_at
    }
```

Design notes: money is `numeric(10,2)` (never float), emails are `citext` (case-insensitive uniqueness), deletes are `RESTRICT`ed and vehicles are soft-deleted so historical bookings keep valid references, and the audit log is append-only by design — corrections are new entries, never edits.

## The double-booking problem

The core invariant — *one vehicle cannot have two overlapping confirmed bookings* — is enforced by PostgreSQL itself, not by application code:

```sql
ALTER TABLE bookings ADD CONSTRAINT no_overlapping_bookings
  EXCLUDE USING gist (
    vehicle_id WITH =,
    period WITH &&
  )
  WHERE (status IN ('confirmed', 'active'));
```

Read as: *no two rows may exist where the vehicle is the same AND the periods overlap, considering only confirmed/active rows.*

- **`tstzrange` with half-open semantics `[start, end)`** — back-to-back rentals share a boundary instant without conflicting, and overlap is the built-in, index-accelerated `&&` operator instead of hand-written date math scattered across queries.
- **The partial `WHERE`** means cancelled and completed bookings automatically release their dates — no cleanup code exists because none is needed.
- **GiST-backed** — the constraint is enforced atomically inside the engine, so it holds under any concurrency, from any client, even direct `psql` access, even buggy application code. The same index accelerates availability queries.
- Exclusion constraints cannot span tables, so booking-vs-block conflicts are checked **inside a transaction that holds the vehicle row lock**. Constraints for intra-table rules; transactions for cross-table rules.

### One lock for every calendar write

The cross-table rule only holds if *every* writer takes the same lock. That rule lives in one helper, `withVehicleLock(vehicleId, fn)` in `src/db/index.js`: it opens a transaction, runs `SELECT ... FOR UPDATE` on the vehicle row, and hands the locked row to `fn`. Creating a booking, creating or deleting a block, requesting, approving or rejecting an extension, cancelling a booking, removing a vehicle and changing its photos all go through it. Because every writer locks the vehicle before any booking or request row, the lock order is the same everywhere and writers cannot deadlock.

Before this helper existed, extension approval locked only the request and booking rows. A host block and an approval running at the same moment could each pass their check and both commit, leaving an extended booking overlapping a block. With an artificial 150 ms pause between check and write, the old code produced that overlap in 10 of 10 attempts; the current code produced it in 0 of 10.

### Proof under concurrency

Firing **20 simultaneous** booking requests for the same vehicle and dates gives:

```
201: 1, 409: 19
```

```sql
SELECT count(*) FROM bookings
WHERE period && tstzrange('2027-03-01','2027-03-05') AND status = 'confirmed';
-- count = 1
```

Exactly one winner, nineteen clean conflicts, zero corruption. This was run by hand; turning it, and the block-vs-extension race above, into automated tests that run on every pull request is the next step.

## ACID mapping

**Atomicity** — every multi-step write is one transaction, including its audit entry (`withTransaction` in `src/db/index.js`). Creating a booking locks the vehicle row, checks availability blocks, computes the price server-side, inserts the booking, and writes an audit entry — all-or-nothing. Cancelling a booking also rejects its pending extension request in the same commit. Extension approval widens the booking period, recomputes the total, and marks the request in a single unit; if the widened period collides with a later booking, the whole transaction rolls back and the request remains `pending`.

**Consistency** — invalid states are unrepresentable. CHECK constraints (roles, statuses, vehicle types, positive prices, non-empty periods), UNIQUE constraints (email, idempotency key per renter, one pending extension per booking), length CHECKs on every user-supplied text column, foreign keys with `ON DELETE RESTRICT`, and the exclusion constraint together define validity, and PostgreSQL refuses any transition outside it — regardless of which code path (or human) attempts the write.

**Isolation** — two layers. `withVehicleLock` serializes every writer touching the same vehicle's calendar, so concurrent bookings, blocks and extensions queue at the row lock. Beneath that, the GiST exclusion constraint arbitrates simultaneous inserts inside the engine itself. Defense in depth: remove the locking code entirely and double-booking is still impossible. The concurrency test is the empirical evidence.

**Durability** — a committed booking is in the write-ahead log on disk before the client receives `201`; a crash a millisecond later loses nothing. (Production-grade durability additionally requires backups and replication.)

## Security

- **Passwords:** bcrypt (cost 12); the hash never leaves the service layer, is never logged, never returned.
- **Auth:** short-lived stateless JWTs (`{ sub, role }`), secret from environment; precise `401` (unauthenticated) vs `403` (unauthorized) semantics.
- **User-enumeration defense:** identical `401 invalid credentials` for wrong-password and unknown-email, plus a dummy bcrypt compare to equalize response timing. Registration still answers `409` for a known email; that closes once email verification exists.
- **Object-level authorization (OWASP API #1):** ownership enforced *inside* the SQL (`WHERE id = $1 AND host_id = $2`) — one atomic statement, no check-then-act gap; `404` instead of `403` for others' resources so attackers cannot confirm resource existence.
- **Mass-assignment defense:** the acting user's id always comes from the verified JWT, never the request body; clients cannot set `total_amount` — prices are computed server-side inside the transaction.
- **Privilege escalation blocked:** registration's zod enum accepts only `host | renter`; `admin` is unreachable from the API.
- **SQL injection structurally impossible:** 100% parameterized queries, including dynamically built filters and partial updates.
- **Race-condition-free uniqueness:** no SELECT-then-INSERT; the code inserts and translates constraint violations (`23505` → 409 duplicate email, `23P01` → 409 booking conflict). The database is the referee; the app handles the referee's decision.
- **Brute-force protection:** rate limiting on `/auth/*` (set `TRUST_PROXY` to the number of proxies in front of the API so limits see real client IPs); `helmet` security headers; CORS pinned to a configured origin.
- **Input limits:** every string has a maximum length in its zod schema and a matching database CHECK; passwords are 8 characters to 72 bytes (bcrypt's limit). City search escapes `%` and `_`.
- **Photos:** a photo row is created only by the upload endpoint, and deletion is by photo id within the host's own vehicle, so no request can point at another host's file.
- **Configuration:** every environment variable is validated with zod at boot (`src/config.js`); the API refuses to start with a missing or short `JWT_SECRET`.
- **No information leakage:** central error handler returns generic messages, logs full detail server-side; pino redacts `Authorization` headers and passwords at the logger level; secrets live in `.env` (gitignored, documented via `.env.example`).
- **Idempotency:** `Idempotency-Key` header on booking creation — a retried request returns the original booking instead of creating a duplicate. Keys are scoped to the renter, expire after 24 hours, and a key reused with a different request body gets `422`.

## Operations

- `GET /healthz` probes the database (`SELECT 1`) and degrades to `503` without crashing — load-balancer ready.
- **Graceful shutdown:** on SIGTERM the server drains in-flight requests, stops cron jobs, closes the pool, then exits (10s force-kill safety net) — enabling zero-downtime deploys.
- **Booking lifecycle jobs (node-cron):** `confirmed → active` when the period starts, `active → completed` when it ends — each a single atomic `UPDATE ... WHERE ... RETURNING`; an hourly "ending soon" job is made idempotent by checking the audit log before writing. Each run takes a Postgres advisory lock, so with several API instances only one runs a job at a time (`RUN_JOBS=false` turns them off on an instance).
- **Structured logging:** pino request and job logs with sensitive fields redacted.
- **Append-only audit trail:** who did what, when, with a `jsonb` payload — system events (cron) log with a null actor.

