import cron from "node-cron"
import { withTransaction } from "../db/index.js"
import logger from "../logger.js"

const log = logger.child({ module: "bookingLifecycle" })

// Every API instance schedules these jobs. Each run first takes a Postgres
// advisory lock for its job, held until its transaction ends, so when several
// instances fire at the same moment only one does the work and the others skip.
// The keys are arbitrary but must stay unique per job.
const LOCK_KEYS = Object.freeze({
    activate: 7_301_001,
    complete: 7_301_002,
    endingSoon: 7_301_003,
})

async function runExclusive(name, lockKey, work) {
    try {
        await withTransaction(async (client) => {
            const lock = await client.query(`SELECT pg_try_advisory_xact_lock($1) AS acquired`, [lockKey])

            if (!lock.rows[0].acquired) {
                log.debug({ job: name }, "job already running elsewhere, skipping")
                return
            }

            await work(client)
        })
    } catch (err) {
        log.error({ err, job: name }, "job failed")
    }
}

function activateStartedBookings() {
    return runExclusive("activateStartedBookings", LOCK_KEYS.activate, async (client) => {
        const result = await client.query(
            `WITH activated AS (
                UPDATE bookings
                SET status = 'active'
                WHERE status = 'confirmed' AND lower(period) <= now()
                RETURNING id
            )
            INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
            SELECT NULL, 'booking.activated', 'booking', id, jsonb_build_object('by', 'system')
            FROM activated
            RETURNING entity_id`
        )

        if (result.rowCount > 0) {
            log.info({ count: result.rowCount }, "activated bookings")
        }
    })
}

function completeEndedBookings() {
    return runExclusive("completeEndedBookings", LOCK_KEYS.complete, async (client) => {
        const result = await client.query(
            `WITH completed AS (
                UPDATE bookings
                SET status = 'completed'
                WHERE status = 'active' AND upper(period) <= now()
                RETURNING id
            )
            INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
            SELECT NULL, 'booking.completed', 'booking', id, jsonb_build_object('by', 'system')
            FROM completed
            RETURNING entity_id`
        )

        if (result.rowCount > 0) {
            log.info({ count: result.rowCount }, "completed bookings")
        }

        // A finished booking cannot be extended any more.
        const rejected = await client.query(
            `UPDATE extension_requests er
             SET status = 'rejected', decided_at = now()
             FROM bookings b
             WHERE er.booking_id = b.id AND er.status = 'pending' AND b.status IN ('completed', 'cancelled')
             RETURNING er.id`
        )

        if (rejected.rowCount > 0) {
            log.info({ count: rejected.rowCount }, "rejected extension requests on finished bookings")
        }
    })
}

function flagEndingSoonBookings() {
    return runExclusive("flagEndingSoonBookings", LOCK_KEYS.endingSoon, async (client) => {
        const result = await client.query(
            `WITH candidates AS (
                SELECT b.id, upper(b.period) AS end_date
                FROM bookings b
                WHERE b.status = 'active'
                  AND upper(b.period) <= now() + interval '24 hours'
                  AND NOT EXISTS (
                      SELECT 1 FROM audit_log a
                      WHERE a.action = 'booking.ending_soon' AND a.entity_id = b.id
                  )
            )
            INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
            SELECT NULL, 'booking.ending_soon', 'booking', id, jsonb_build_object('by', 'system', 'end_date', end_date)
            FROM candidates
            RETURNING entity_id, details`
        )

        for (const row of result.rows) {
            log.info({ bookingId: row.entity_id, details: row.details }, "booking ending soon")
        }
    })
}

export function startJobs() {
    return [
        cron.schedule("*/15 * * * *", activateStartedBookings),
        cron.schedule("*/15 * * * *", completeEndedBookings),
        cron.schedule("0 * * * *", flagEndingSoonBookings),
    ]
}
