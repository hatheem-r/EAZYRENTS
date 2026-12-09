import { Pool } from "pg"
import logger from "../logger.js"
import { HttpError } from "../utils/httpError.js"

// DATABASE_URL is validated in config.js when the API boots. It is read
// straight from the environment here so scripts (seed) can use the pool
// without the API's full configuration.
const pool = new Pool({ connectionString: process.env.DATABASE_URL })

pool.on("error", (err) => {
    logger.error(err)
})

export function query(text, params) {
    return pool.query(text, params)
}

// Runs fn(client) inside one transaction: COMMIT if it resolves, ROLLBACK if
// it throws. Every multi-step write (a change plus its audit entry) goes
// through here so the two can never be split by a crash.
export async function withTransaction(fn) {
    const client = await pool.connect()

    try {
        await client.query("BEGIN")
        const result = await fn(client)
        await client.query("COMMIT")
        return result
    } catch (err) {
        try {
            await client.query("ROLLBACK")
        } catch (rollbackErr) {
            logger.error(rollbackErr, "rollback failed")
        }

        throw err
    } finally {
        client.release()
    }
}

// The calendar rule, in one place: any write that changes what a vehicle's
// calendar looks like (booking, block, extension, cancellation, removal)
// first takes a row lock on that vehicle, then does its checks and writes.
//
// The GiST exclusion constraints already stop two bookings (or two blocks)
// from overlapping inside one table. They cannot span tables, so the
// booking-vs-block rule relies on every writer queueing on this same lock.
// Writers always lock the vehicle before any booking or request row, so the
// lock order is the same everywhere and cannot deadlock.
//
// fn receives (client, vehicle). The vehicle row is returned whatever its
// status or owner; callers decide what they accept. Throws 404 when the
// vehicle does not exist.
export function withVehicleLock(vehicleId, fn) {
    return withTransaction(async (client) => {
        const result = await client.query(
            `SELECT id, host_id, status, price_per_day
             FROM vehicles
             WHERE id = $1
             FOR UPDATE`,
            [vehicleId]
        )

        const vehicle = result.rows[0]

        if (!vehicle) {
            throw new HttpError(404, "vehicle not found")
        }

        return fn(client, vehicle)
    })
}

export async function insertAudit(client, { actorId, action, entityType, entityId, details }) {
    await client.query(
        `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, $3, $4, $5)`,
        [actorId, action, entityType, entityId, details === undefined ? null : JSON.stringify(details)]
    )
}

export { pool }
