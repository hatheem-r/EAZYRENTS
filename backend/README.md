# EazyRents API

The Express and PostgreSQL backend for EazyRents. Setup, the API reference and the project layout are in the [root README](../README.md); the data model and the concurrency design are in [docs/architecture.md](../docs/architecture.md).

## Configuration

Copy `.env.example` to `.env`. The API validates every variable at boot (`src/config.js`) and exits with a message naming any that are missing or invalid.

| Variable | Required | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | yes | | `postgres://user:password@host:5432/db` |
| `JWT_SECRET` | yes | | At least 32 characters: `openssl rand -hex 64` |
| `PORT` | no | `3000` | |
| `JWT_EXPIRES_IN` | no | `7d` | Any value `jsonwebtoken` accepts, such as `15m` |
| `CORS_ORIGIN` | no | `http://localhost:5173` | Origin of the web app |
| `TRUST_PROXY` | no | `0` | Number of proxies in front of the API, so rate limits see client IPs |
| `RUN_JOBS` | no | `true` | `false` stops this instance running the lifecycle jobs |
| `NODE_ENV` | no | `development` | `production` switches logs to JSON |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start with nodemon |
| `npm start` | Start |
| `npm run migrate up` | Apply pending migrations (`down` rolls back one) |
| `npm run migrate create name` | New migration file |
| `npm run seed` | Wipe the database and load demo data (refuses with `NODE_ENV=production`) |
