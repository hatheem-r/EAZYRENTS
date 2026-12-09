# EazyRents

**Peer-to-peer vehicle rental for travellers in Sri Lanka.**

Hosts list cars, vans, SUVs, bikes, scooters and tuk-tuks, set a daily price, and block out dates when a vehicle is unavailable. Renters search by type, city and price, book a date range, ask the host for an extension, and cancel before the trip starts.

A vehicle can never be double-booked: PostgreSQL itself refuses overlapping bookings, and every write to a vehicle's calendar goes through one row lock. [docs/architecture.md](docs/architecture.md) explains how.

---

<table width="100%">
  <!-- Row 1 -->
  <tr>
    <td align="center" width="50%"><img src="screenshots/home.png" alt="Home" width="100%"></td>
    <td align="center" width="50%"><img src="screenshots/vehicles.png" alt="Vehicles" width="100%"></td>
  </tr>
  <!-- Row 2 -->
  <tr>
    <td align="center" width="25%"><img src="screenshots/booking.png" alt="Booking" width="100%"></td>
    <td align="center" width="25%"><img src="screenshots/bookings.png" alt="Customers' Bookings page" width="100%"></td>
    <td align="center" width="25%"><img src="screenshots/host_vehicle.png" alt="Host creating a Vehicle" width="100%"></td>
    <td align="center" width="25%"><img src="screenshots/host_booking.png" alt="Host Vehicles' orders" width="100%"></td>
  </tr>
</table>

---

## Features

**Renters**
- Browse by vehicle type with live counts, filter by city and price, page through results
- See a vehicle's photos, description and an availability calendar
- Book a date range (1 to 90 days); double-clicks and retries never create a second booking
- See active, upcoming and past bookings; cancel before the start date; request an extension

**Hosts**
- Add, edit and remove vehicles; upload up to 10 photos per vehicle
- Block dates for maintenance or personal use
- See who has which vehicle and until when
- Approve or reject extension requests

## Stack

| Part | Technology |
|---|---|
| API | Node.js 22, Express 5 (ES modules), zod, pino, node-cron |
| Database | PostgreSQL 16, node-pg-migrate, GiST exclusion constraints |
| Web app | React 19, Vite, react-router 7, react-day-picker |
| Auth | bcrypt, JWT |

## Running it

### With Docker

```bash
docker compose up --build
```

This starts Postgres, runs the migrations, and serves the API on http://localhost:3000 and the web app on http://localhost:8080. Load demo data with:

```bash
docker compose exec -e NODE_ENV=development backend npm run seed
```

### Without Docker

Prerequisites: Node 22, PostgreSQL 15 or newer.

```bash
# API
cd backend
cp .env.example .env        # set DATABASE_URL and a JWT_SECRET of at least 32 characters
npm ci
npm run migrate up
npm run seed                # demo hosts, renters, vehicles and bookings
npm run dev                 # http://localhost:3000

# Web app, in a second terminal
cd frontend
cp .env.example .env        # VITE_API_URL=http://localhost:3000
npm ci
npm run dev                 # http://localhost:5173
```

The seed script prints the demo accounts; they all use the password `password123`.

## API reference

| Method | Path | Auth | Role | Description |
|---|---|---|---|---|
| GET | `/healthz` | — | — | Liveness and database probe |
| POST | `/auth/register` | — | — | Register as `host` or `renter` |
| POST | `/auth/login` | — | — | Log in, returns a JWT |
| GET | `/vehicles` | — | — | Search: `type, city, minPrice, maxPrice, page, limit` |
| GET | `/vehicles/facets` | — | — | Vehicle counts by type and city |
| GET | `/vehicles/:id` | — | — | Details, photos and `unavailable_dates` |
| POST | `/vehicles` | ✓ | host | Create a vehicle |
| PATCH | `/vehicles/:id` | ✓ | host (owner) | Partial update |
| DELETE | `/vehicles/:id` | ✓ | host (owner) | Remove (cancels bookings that have not started) |
| POST | `/vehicles/:id/photos` | ✓ | host (owner) | Upload up to 5 photos (multipart field `photos`) |
| DELETE | `/vehicles/:id/photos/:photoId` | ✓ | host (owner) | Delete one photo |
| GET | `/vehicles/:id/blocks` | ✓ | host (owner) | List blocked periods |
| POST | `/vehicles/:id/blocks` | ✓ | host (owner) | Block a date range |
| DELETE | `/vehicles/:id/blocks/:blockId` | ✓ | host (owner) | Remove a block |
| POST | `/bookings` | ✓ | renter | Book (supports `Idempotency-Key`) |
| GET | `/bookings/mine` | ✓ | renter | My bookings and days remaining |
| POST | `/bookings/:id/cancel` | ✓ | renter (owner) | Cancel before the start date |
| POST | `/bookings/:id/extension` | ✓ | renter (owner) | Request a later end date |
| GET | `/host/vehicles` | ✓ | host | My vehicles |
| GET | `/host/bookings` | ✓ | host | Bookings on my vehicles (`?status=`) |
| GET | `/host/extensions` | ✓ | host | Pending extension requests |
| POST | `/extensions/:id/approve` | ✓ | host (owner) | Approve an extension |
| POST | `/extensions/:id/reject` | ✓ | host (owner) | Reject an extension |

Errors have the shape `{ "error": { "message": "..." } }`; validation failures carry `code` and field `details` instead. `409` means a conflict (dates taken, duplicate email), `422` means an `Idempotency-Key` was reused with a different request, and `404` covers both not found and not yours.

## Project structure

```
backend/
├── src/
│   ├── server.js        # app wiring, health check, graceful shutdown
│   ├── config.js        # environment validation
│   ├── db/index.js      # pg pool, withTransaction, withVehicleLock
│   ├── routes/          # URLs and zod schemas
│   ├── controllers/     # HTTP in and out
│   ├── services/        # business rules and transactions
│   ├── middleware/      # auth, validation, uploads, errors
│   ├── jobs/            # booking lifecycle (cron)
│   └── storage/         # uploaded image files
├── migrations/          # schema history (node-pg-migrate)
└── scripts/seed.js      # demo data
frontend/                # React app, see frontend/README.md
docs/architecture.md     # data model, concurrency and ACID design
```
