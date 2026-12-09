import { query, withVehicleLock, insertAudit } from "../db/index.js"
import { HttpError } from "../utils/httpError.js"
import { assertRentalDuration, priceFor, rentalDays } from "./bookingRules.js"

const EXTENDABLE_STATUSES = ["confirmed", "active"]

export async function requestExtension(renterId, bookingId, requestedEnd) {
    const lookup = await query(`SELECT vehicle_id FROM bookings WHERE id = $1 AND renter_id = $2`, [
        bookingId,
        renterId,
    ])

    if (!lookup.rows[0]) {
        throw new HttpError(404, "booking not found")
    }

    try {
        return await withVehicleLock(lookup.rows[0].vehicle_id, async (client, vehicle) => {
            const bookingResult = await client.query(
                `SELECT id, status, lower(period) AS current_start, upper(period) AS current_end
                 FROM bookings
                 WHERE id = $1 AND renter_id = $2
                 FOR UPDATE`,
                [bookingId, renterId]
            )

            const booking = bookingResult.rows[0]

            if (!booking || !EXTENDABLE_STATUSES.includes(booking.status) || vehicle.status !== "active") {
                throw new HttpError(404, "booking not found")
            }

            if (new Date(requestedEnd) <= new Date(booking.current_end)) {
                throw new HttpError(400, "requested end must be after the current end date")
            }

            assertRentalDuration(booking.current_start, requestedEnd)

            const existingPending = await client.query(
                `SELECT 1 FROM extension_requests WHERE booking_id = $1 AND status = 'pending'`,
                [bookingId]
            )

            if (existingPending.rows[0]) {
                throw new HttpError(409, "an extension request is already pending")
            }

            const insertResult = await client.query(
                `INSERT INTO extension_requests (booking_id, requested_end)
                 VALUES ($1, $2)
                 RETURNING *`,
                [bookingId, requestedEnd]
            )

            const request = insertResult.rows[0]

            await insertAudit(client, {
                actorId: renterId,
                action: "extension.requested",
                entityType: "extension",
                entityId: request.id,
                details: { bookingId, requestedEnd },
            })

            return request
        })
    } catch (err) {
        // extension_requests_one_pending_per_booking: the database's backstop
        // for the check above.
        if (err.code === "23505") {
            throw new HttpError(409, "an extension request is already pending")
        }

        throw err
    }
}

export async function decideExtension(hostId, requestId, decision) {
    const lookup = await query(
        `SELECT b.vehicle_id
         FROM extension_requests er
         JOIN bookings b ON b.id = er.booking_id
         JOIN vehicles v ON v.id = b.vehicle_id
         WHERE er.id = $1 AND v.host_id = $2`,
        [requestId, hostId]
    )

    if (!lookup.rows[0]) {
        throw new HttpError(404, "request not found")
    }

    try {
        // Lock the vehicle before the request and booking rows, like every
        // other calendar write. Without it, a host block created at the same
        // moment could pass its booking check while this approval passed its
        // block check, and both would commit overlapping periods.
        return await withVehicleLock(lookup.rows[0].vehicle_id, async (client, vehicle) => {
            if (vehicle.host_id !== hostId) {
                throw new HttpError(404, "request not found")
            }

            const result = await client.query(
                `SELECT er.id, er.status, er.requested_end,
                        b.id AS booking_id, b.vehicle_id, b.status AS booking_status,
                        lower(b.period) AS current_start, upper(b.period) AS current_end
                 FROM extension_requests er
                 JOIN bookings b ON b.id = er.booking_id
                 WHERE er.id = $1
                 FOR UPDATE OF er, b`,
                [requestId]
            )

            const row = result.rows[0]

            if (!row) {
                throw new HttpError(404, "request not found")
            }

            if (row.status !== "pending") {
                throw new HttpError(409, "request already decided")
            }

            if (decision === "rejected") {
                const requestUpdate = await client.query(
                    `UPDATE extension_requests SET status = 'rejected', decided_at = now() WHERE id = $1 RETURNING *`,
                    [requestId]
                )

                await insertAudit(client, {
                    actorId: hostId,
                    action: "extension.rejected",
                    entityType: "extension_request",
                    entityId: requestId,
                    details: { bookingId: row.booking_id },
                })

                return { request: requestUpdate.rows[0] }
            }

            // A cancelled or completed booking is over: approving would widen
            // a dead period and add money to it.
            if (!EXTENDABLE_STATUSES.includes(row.booking_status) || vehicle.status !== "active") {
                throw new HttpError(409, "booking can no longer be extended")
            }

            const requestedEnd = new Date(row.requested_end)
            const currentEnd = new Date(row.current_end)
            const currentStart = new Date(row.current_start)

            if (!(requestedEnd > currentEnd)) {
                throw new HttpError(400, "requested end no longer extends the booking")
            }

            assertRentalDuration(currentStart, requestedEnd)

            const blockConflict = await client.query(
                `SELECT 1 FROM availability_blocks WHERE vehicle_id = $1 AND period && tstzrange($2, $3) LIMIT 1`,
                [row.vehicle_id, currentEnd.toISOString(), requestedEnd.toISOString()]
            )

            if (blockConflict.rows[0]) {
                throw new HttpError(409, "extension conflicts with a blocked period")
            }

            const addedAmount = priceFor(rentalDays(currentEnd, requestedEnd), vehicle.price_per_day)

            const bookingUpdate = await client.query(
                `UPDATE bookings
                 SET period = tstzrange($2, $3), total_amount = total_amount + $4
                 WHERE id = $1
                 RETURNING id, lower(period) AS start_date, upper(period) AS end_date, total_amount, status`,
                [row.booking_id, currentStart.toISOString(), requestedEnd.toISOString(), addedAmount]
            )

            const booking = bookingUpdate.rows[0]

            const requestUpdate = await client.query(
                `UPDATE extension_requests SET status = 'approved', decided_at = now() WHERE id = $1 RETURNING *`,
                [requestId]
            )

            await insertAudit(client, {
                actorId: hostId,
                action: "extension.approved",
                entityType: "extension_request",
                entityId: requestId,
                details: {
                    bookingId: row.booking_id,
                    oldPeriod: { start: currentStart.toISOString(), end: currentEnd.toISOString() },
                    newPeriod: { start: currentStart.toISOString(), end: requestedEnd.toISOString() },
                },
            })

            return { request: requestUpdate.rows[0], booking }
        })
    } catch (err) {
        if (err.code === "23P01") {
            throw new HttpError(409, "extension conflicts with a later booking")
        }

        throw err
    }
}

export async function listHostExtensionRequests(hostId) {
    const result = await query(
        `SELECT er.id, er.requested_end, er.status, er.created_at,
                b.id AS booking_id, lower(b.period) AS start_date, upper(b.period) AS end_date,
                u.name AS renter_name, v.make, v.model
         FROM extension_requests er
         JOIN bookings b ON b.id = er.booking_id
         JOIN vehicles v ON v.id = b.vehicle_id
         JOIN users u ON u.id = b.renter_id
         WHERE v.host_id = $1 AND er.status = 'pending'
         ORDER BY er.created_at ASC`,
        [hostId]
    )

    return result.rows
}
