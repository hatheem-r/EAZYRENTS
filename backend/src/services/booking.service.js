import { createHash } from "crypto"
import { query, withVehicleLock, insertAudit } from "../db/index.js"
import { HttpError } from "../utils/httpError.js"
import { assertRentalDuration, priceFor } from "./bookingRules.js"

// A key may be replayed for 24 hours. After that it is released and the
// renter can use it for a new booking.
const IDEMPOTENCY_WINDOW = "24 hours"
const IDEMPOTENCY_CONSTRAINT = "bookings_renter_idempotency_key_unique"

function requestHash({ vehicleId, start, end }) {
    return createHash("sha256")
        .update(JSON.stringify([vehicleId, start.toISOString(), end.toISOString()]))
        .digest("hex")
}

// Returns the renter's earlier booking for this key, if it is still inside
// the replay window. A key reused with a different request body is refused:
// returning the old booking would hide that the new dates were never booked.
async function findReplay(db, renterId, idempotencyKey, hash) {
    const result = await db.query(
        `SELECT * FROM bookings
         WHERE renter_id = $1 AND idempotency_key = $2
           AND created_at > now() - interval '${IDEMPOTENCY_WINDOW}'`,
        [renterId, idempotencyKey]
    )

    const existing = result.rows[0]

    if (!existing) {
        return null
    }

    if (existing.idempotency_request_hash !== hash) {
        throw new HttpError(422, "Idempotency-Key was already used for a different booking request")
    }

    const { idempotency_request_hash, ...booking } = existing
    return { ...booking, reused: true }
}

export async function createBooking(renterId, { vehicleId, startDate, endDate, idempotencyKey }) {
    const start = new Date(startDate)
    const end = new Date(endDate)
    const hash = idempotencyKey ? requestHash({ vehicleId, start, end }) : null

    if (idempotencyKey) {
        const replay = await findReplay({ query }, renterId, idempotencyKey, hash)

        if (replay) {
            return replay
        }
    }

    const days = assertRentalDuration(start, end)

    try {
        return await withVehicleLock(vehicleId, async (client, vehicle) => {
            if (idempotencyKey) {
                // A request with the same key may have committed while this
                // one waited for the vehicle lock: answer with its booking.
                const replay = await findReplay(client, renterId, idempotencyKey, hash)

                if (replay) {
                    return replay
                }
            }

            if (vehicle.status !== "active") {
                throw new HttpError(404, "vehicle not found")
            }

            const blockResult = await client.query(
                `SELECT 1 FROM availability_blocks WHERE vehicle_id = $1 AND period && tstzrange($2, $3) LIMIT 1`,
                [vehicleId, start.toISOString(), end.toISOString()]
            )

            if (blockResult.rows[0]) {
                throw new HttpError(409, "vehicle unavailable for those dates")
            }

            if (idempotencyKey) {
                // Release this renter's expired use of the key, if any, so the
                // unique constraint only ever sees live keys.
                await client.query(
                    `UPDATE bookings
                     SET idempotency_key = NULL, idempotency_request_hash = NULL
                     WHERE renter_id = $1 AND idempotency_key = $2
                       AND created_at <= now() - interval '${IDEMPOTENCY_WINDOW}'`,
                    [renterId, idempotencyKey]
                )
            }

            const total = priceFor(days, vehicle.price_per_day)

            const bookingResult = await client.query(
                `INSERT INTO bookings (vehicle_id, renter_id, period, total_amount, idempotency_key, idempotency_request_hash)
                 VALUES ($1, $2, tstzrange($3, $4), $5, $6, $7)
                 RETURNING *`,
                [vehicleId, renterId, start.toISOString(), end.toISOString(), total, idempotencyKey ?? null, hash]
            )

            const { idempotency_request_hash, ...booking } = bookingResult.rows[0]

            await insertAudit(client, {
                actorId: renterId,
                action: "booking.created",
                entityType: "booking",
                entityId: booking.id,
                details: {
                    vehicleId,
                    period: { startDate: start.toISOString(), endDate: end.toISOString() },
                },
            })

            return booking
        })
    } catch (err) {
        if (err.code === "23P01") {
            throw new HttpError(409, "vehicle already booked for those dates")
        }

        // The same key was used at the same moment for a different vehicle
        // (a different lock). The unique index made this insert wait for the
        // other one to commit; answer as a replay would.
        if (err.code === "23505" && err.constraint === IDEMPOTENCY_CONSTRAINT) {
            const replay = await findReplay({ query }, renterId, idempotencyKey, hash)

            if (replay) {
                return replay
            }
        }

        throw err
    }
}

export async function cancelBooking(renterId, bookingId) {
    const lookup = await query(`SELECT vehicle_id FROM bookings WHERE id = $1 AND renter_id = $2`, [
        bookingId,
        renterId,
    ])

    if (!lookup.rows[0]) {
        throw new HttpError(404, "booking not found or cannot be cancelled")
    }

    // A booking never moves to another vehicle, so the id read above is safe
    // to lock on.
    return withVehicleLock(lookup.rows[0].vehicle_id, async (client) => {
        const result = await client.query(
            `UPDATE bookings
             SET status = 'cancelled'
             WHERE id = $1 AND renter_id = $2 AND status IN ('pending', 'confirmed')
             RETURNING id`,
            [bookingId, renterId]
        )

        if (result.rowCount === 0) {
            throw new HttpError(404, "booking not found or cannot be cancelled")
        }

        // A cancelled booking cannot be extended, so any open request dies with it.
        const rejected = await client.query(
            `UPDATE extension_requests
             SET status = 'rejected', decided_at = now()
             WHERE booking_id = $1 AND status = 'pending'
             RETURNING id`,
            [bookingId]
        )

        await insertAudit(client, {
            actorId: renterId,
            action: "booking.cancelled",
            entityType: "booking",
            entityId: bookingId,
            details: { bookingId, rejectedExtensions: rejected.rows.map((r) => r.id) },
        })

        return result.rows[0]
    })
}

export async function listMyBookings(renterId) {
    const result = await query(
        `SELECT
            b.id,
            b.status,
            b.total_amount,
            lower(b.period) AS start_date,
            upper(b.period) AS end_date,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (upper(b.period) - now())) / 86400))::int AS days_remaining,
            jsonb_build_object('id', v.id, 'make', v.make, 'model', v.model, 'type', v.type, 'city', v.city) AS vehicle
         FROM bookings b
         JOIN vehicles v ON v.id = b.vehicle_id
         WHERE b.renter_id = $1
         ORDER BY start_date DESC`,
        [renterId]
    )

    return result.rows
}

export async function listHostBookings(hostId, { status } = {}) {
    const conditions = ["v.host_id = $1"]
    const params = [hostId]

    if (status !== undefined) {
        params.push(status)
        conditions.push(`b.status = $${params.length}`)
    }

    const result = await query(
        `SELECT
            b.id,
            b.status,
            b.total_amount,
            lower(b.period) AS start_date,
            upper(b.period) AS end_date,
            jsonb_build_object('id', v.id, 'make', v.make, 'model', v.model) AS vehicle,
            jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email) AS renter
         FROM bookings b
         JOIN vehicles v ON v.id = b.vehicle_id
         JOIN users u ON u.id = b.renter_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY start_date DESC`,
        params
    )

    return result.rows
}
