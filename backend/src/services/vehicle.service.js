import { query, withVehicleLock, insertAudit } from "../db/index.js"
import { HttpError } from "../utils/httpError.js"
import * as storage from "../storage/localStorage.js"
import logger from "../logger.js"

const DEFAULT_LIMIT = 12
const MAX_LIMIT = 50
const DEFAULT_PAGE = 1
const MAX_PHOTOS_PER_VEHICLE = 10
// Photos are not a vehicle field. They live in vehicle_photos and change only
// through addVehiclePhotos/removeVehiclePhoto.
const UPDATABLE_FIELDS = ["type", "make", "model", "price_per_day", "city", "description"]

// A vehicle's photos as [{ id, url }], oldest first. Used in every query that
// returns vehicles, against a vehicles row aliased "v".
const PHOTOS_JSON = `COALESCE(
    (SELECT json_agg(json_build_object('id', p.id, 'url', p.url) ORDER BY p.created_at, p.id)
     FROM vehicle_photos p
     WHERE p.vehicle_id = v.id),
    '[]'::json
) AS photos`

// city is matched with ILIKE for case-insensitivity only. Escape the LIKE
// wildcards so "%" or "_" in a search are taken literally.
function escapeLike(value) {
    return value.replace(/[\\%_]/g, "\\$&")
}

function notFound() {
    return new HttpError(404, "vehicle not found")
}

export async function listVehicles({ type, city, minPrice, maxPrice, page, limit } = {}) {
    const conditions = ["v.status = 'active'"]
    const params = []

    if (type !== undefined) {
        params.push(type)
        conditions.push(`v.type = $${params.length}`)
    }

    if (city !== undefined) {
        params.push(escapeLike(city))
        conditions.push(`v.city ILIKE $${params.length} ESCAPE '\\'`)
    }

    if (minPrice !== undefined) {
        params.push(minPrice)
        conditions.push(`v.price_per_day >= $${params.length}`)
    }

    if (maxPrice !== undefined) {
        params.push(maxPrice)
        conditions.push(`v.price_per_day <= $${params.length}`)
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`

    const safeLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
    const safePage = page ?? DEFAULT_PAGE
    const offset = (safePage - 1) * safeLimit

    const rowsResult = await query(
        `SELECT v.*, ${PHOTOS_JSON}
         FROM vehicles v
         ${whereClause}
         ORDER BY v.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, safeLimit, offset]
    )

    const countResult = await query(`SELECT COUNT(*) FROM vehicles v ${whereClause}`, params)

    return {
        vehicles: rowsResult.rows,
        page: safePage,
        limit: safeLimit,
        total: Number(countResult.rows[0].count),
    }
}

export async function getVehicleFacets() {
    // TODO: candidate for Redis caching — facets change far less often than they're read
    const typesResult = await query(
        `SELECT type, count(*)::int AS count
         FROM vehicles
         WHERE status = 'active'
         GROUP BY type
         ORDER BY count DESC`
    )

    const citiesResult = await query(
        `SELECT min(city) AS city, count(*)::int AS count
         FROM vehicles
         WHERE status = 'active'
         GROUP BY lower(city)
         ORDER BY city ASC`
    )

    return {
        types: typesResult.rows,
        cities: citiesResult.rows,
    }
}

export async function listHostVehicles(hostId) {
    const result = await query(
        `SELECT v.*, ${PHOTOS_JSON}
         FROM vehicles v
         WHERE v.host_id = $1 AND v.status = 'active'
         ORDER BY v.created_at DESC`,
        [hostId]
    )

    return result.rows
}

export async function listVehicleBlocks(hostId, vehicleId) {
    const ownership = await query(`SELECT 1 FROM vehicles WHERE id = $1 AND host_id = $2`, [vehicleId, hostId])

    if (ownership.rowCount === 0) {
        throw notFound()
    }

    const result = await query(
        `SELECT b.id, lower(b.period) AS start_date, upper(b.period) AS end_date, b.reason
         FROM availability_blocks b
         JOIN vehicles v ON v.id = b.vehicle_id
         WHERE b.vehicle_id = $1 AND v.host_id = $2
         ORDER BY start_date`,
        [vehicleId, hostId]
    )

    return result.rows
}

export async function createBlock(hostId, vehicleId, { startDate, endDate, reason }) {
    try {
        return await withVehicleLock(vehicleId, async (client, vehicle) => {
            if (vehicle.host_id !== hostId || vehicle.status !== "active") {
                throw notFound()
            }

            const bookingConflict = await client.query(
                `SELECT 1 FROM bookings
                 WHERE vehicle_id = $1 AND status IN ('confirmed', 'active') AND period && tstzrange($2, $3)
                 LIMIT 1`,
                [vehicleId, startDate, endDate]
            )

            if (bookingConflict.rows[0]) {
                throw new HttpError(409, "dates conflict with an existing booking")
            }

            const blockResult = await client.query(
                `INSERT INTO availability_blocks (vehicle_id, period, reason)
                 VALUES ($1, tstzrange($2, $3), $4)
                 RETURNING id, lower(period) AS start_date, upper(period) AS end_date, reason`,
                [vehicleId, startDate, endDate, reason ?? null]
            )

            const block = blockResult.rows[0]

            await insertAudit(client, {
                actorId: hostId,
                action: "block.created",
                entityType: "block",
                entityId: block.id,
                details: { vehicleId, period: { startDate, endDate } },
            })

            return block
        })
    } catch (err) {
        if (err.code === "23P01") {
            throw new HttpError(409, "dates overlap an existing block")
        }

        throw err
    }
}

export async function deleteBlock(hostId, vehicleId, blockId) {
    return withVehicleLock(vehicleId, async (client, vehicle) => {
        if (vehicle.host_id !== hostId) {
            throw new HttpError(404, "block not found")
        }

        const result = await client.query(
            `DELETE FROM availability_blocks
             WHERE id = $1 AND vehicle_id = $2
             RETURNING id, lower(period) AS start_date, upper(period) AS end_date`,
            [blockId, vehicleId]
        )

        const block = result.rows[0]

        if (!block) {
            throw new HttpError(404, "block not found")
        }

        await insertAudit(client, {
            actorId: hostId,
            action: "block.deleted",
            entityType: "block",
            entityId: blockId,
            details: { vehicleId, period: { startDate: block.start_date, endDate: block.end_date } },
        })

        return { id: block.id }
    })
}

async function selectPhotos(client, vehicleId) {
    const result = await client.query(
        `SELECT id, url FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY created_at, id`,
        [vehicleId]
    )

    return result.rows
}

async function deleteFiles(urls, context) {
    for (const url of urls) {
        try {
            await storage.deleteImage(url)
        } catch (err) {
            // The database is the source of truth; an orphaned file is a
            // cleanup problem, a row pointing at a missing file is a bug.
            logger.error({ err, url }, context)
        }
    }
}

export async function addVehiclePhotos(hostId, vehicleId, files) {
    if (!files || files.length === 0) {
        throw new HttpError(400, "no files uploaded")
    }

    // Cheap early answer before writing anything to disk. The authoritative
    // check runs again below, under the vehicle lock.
    const precheck = await query(
        `SELECT (SELECT count(*)::int FROM vehicle_photos WHERE vehicle_id = v.id) AS count
         FROM vehicles v
         WHERE v.id = $1 AND v.host_id = $2 AND v.status = 'active'`,
        [vehicleId, hostId]
    )

    if (!precheck.rows[0]) {
        throw notFound()
    }

    if (precheck.rows[0].count + files.length > MAX_PHOTOS_PER_VEHICLE) {
        throw new HttpError(400, `maximum ${MAX_PHOTOS_PER_VEHICLE} photos per vehicle`)
    }

    // Files cannot take part in the transaction, so write them first and
    // remove them again if the transaction does not commit.
    const urls = []

    try {
        for (const file of files) {
            const saved = await storage.saveImage(file.buffer, file.detectedMimeType)
            urls.push(saved.url)
        }

        return await withVehicleLock(vehicleId, async (client, vehicle) => {
            if (vehicle.host_id !== hostId || vehicle.status !== "active") {
                throw notFound()
            }

            const countResult = await client.query(
                `SELECT count(*)::int AS count FROM vehicle_photos WHERE vehicle_id = $1`,
                [vehicleId]
            )

            if (countResult.rows[0].count + urls.length > MAX_PHOTOS_PER_VEHICLE) {
                throw new HttpError(400, `maximum ${MAX_PHOTOS_PER_VEHICLE} photos per vehicle`)
            }

            // clock_timestamp() advances per row, so photos keep upload order.
            const inserted = await client.query(
                `INSERT INTO vehicle_photos (vehicle_id, url, created_at)
                 SELECT $1, url, clock_timestamp()
                 FROM unnest($2::text[]) WITH ORDINALITY AS u(url, ord)
                 ORDER BY ord
                 RETURNING id`,
                [vehicleId, urls]
            )

            await insertAudit(client, {
                actorId: hostId,
                action: "vehicle.photos_added",
                entityType: "vehicle",
                entityId: vehicleId,
                details: { photoIds: inserted.rows.map((row) => row.id), urls },
            })

            return selectPhotos(client, vehicleId)
        })
    } catch (err) {
        await deleteFiles(urls, "failed to clean up uploaded file after a failed photo upload")
        throw err
    }
}

export async function removeVehiclePhoto(hostId, vehicleId, photoId) {
    const { url, photos } = await withVehicleLock(vehicleId, async (client, vehicle) => {
        if (vehicle.host_id !== hostId || vehicle.status !== "active") {
            throw notFound()
        }

        // The row, not a client-supplied URL, decides which file is deleted,
        // and the row can only belong to this host's vehicle.
        const deleted = await client.query(
            `DELETE FROM vehicle_photos WHERE id = $1 AND vehicle_id = $2 RETURNING url`,
            [photoId, vehicleId]
        )

        if (!deleted.rows[0]) {
            throw new HttpError(404, "photo not found")
        }

        await insertAudit(client, {
            actorId: hostId,
            action: "vehicle.photo_removed",
            entityType: "vehicle",
            entityId: vehicleId,
            details: { photoId, url: deleted.rows[0].url },
        })

        return { url: deleted.rows[0].url, photos: await selectPhotos(client, vehicleId) }
    })

    // Only after the commit: if the transaction had rolled back, the photo
    // would still be listed and its file must still exist.
    await deleteFiles([url], "failed to delete vehicle photo file from storage")

    return photos
}

export async function getVehicleById(id) {
    const vehicleResult = await query(
        `SELECT v.*, ${PHOTOS_JSON}
         FROM vehicles v
         WHERE v.id = $1 AND v.status = 'active'`,
        [id]
    )

    const vehicle = vehicleResult.rows[0]

    if (!vehicle) {
        throw notFound()
    }

    const unavailableResult = await query(
        `SELECT lower(period) AS start_date, upper(period) AS end_date
         FROM bookings
         WHERE vehicle_id = $1 AND status IN ('confirmed', 'active')
         UNION
         SELECT lower(period) AS start_date, upper(period) AS end_date
         FROM availability_blocks
         WHERE vehicle_id = $1`,
        [id]
    )

    return {
        ...vehicle,
        unavailable_dates: unavailableResult.rows,
    }
}

// Photos are deliberately not accepted here: they can only be added through
// the upload endpoint, which stores the file and creates its row together.
export async function createVehicle(hostId, data) {
    const { type, make, model, price_per_day, city, description } = data

    const result = await query(
        `INSERT INTO vehicles (host_id, type, make, model, price_per_day, city, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [hostId, type, make, model, price_per_day, city, description ?? null]
    )

    return { ...result.rows[0], photos: [] }
}

export async function updateVehicle(hostId, vehicleId, data) {
    const setClauses = []
    const params = []

    for (const field of UPDATABLE_FIELDS) {
        if (data[field] !== undefined) {
            params.push(data[field])
            setClauses.push(`${field} = $${params.length}`)
        }
    }

    params.push(vehicleId, hostId)

    const result = await query(
        `WITH v AS (
            UPDATE vehicles
            SET ${setClauses.join(", ")}
            WHERE id = $${params.length - 1} AND host_id = $${params.length} AND status = 'active'
            RETURNING *
         )
         SELECT v.*, ${PHOTOS_JSON} FROM v`,
        params
    )

    if (result.rowCount === 0) {
        throw notFound()
    }

    return result.rows[0]
}

export async function removeVehicle(hostId, vehicleId) {
    return withVehicleLock(vehicleId, async (client, vehicle) => {
        if (vehicle.host_id !== hostId || vehicle.status !== "active") {
            throw notFound()
        }

        await client.query(`UPDATE vehicles SET status = 'removed' WHERE id = $1`, [vehicleId])

        // Policy: removing a vehicle only cancels bookings that haven't started yet.
        // Bookings already underway (status 'active', or 'confirmed' with a period
        // that has already begun) are left alone — the renter already has the
        // vehicle, so the rental runs to its natural end and the lifecycle job
        // completes it normally.
        const cancelledResult = await client.query(
            `UPDATE bookings
             SET status = 'cancelled'
             WHERE vehicle_id = $1 AND status IN ('pending', 'confirmed') AND lower(period) > now()
             RETURNING id, renter_id`,
            [vehicleId]
        )

        const cancelledBookings = cancelledResult.rows

        const rejectedResult = await client.query(
            `UPDATE extension_requests er
             SET status = 'rejected', decided_at = now()
             FROM bookings b
             WHERE er.booking_id = b.id AND b.vehicle_id = $1 AND er.status = 'pending'
             RETURNING er.id`,
            [vehicleId]
        )

        const rejectedExtensions = rejectedResult.rows

        await insertAudit(client, {
            actorId: hostId,
            action: "vehicle.removed",
            entityType: "vehicle",
            entityId: vehicleId,
            details: {
                cancelledBookings: cancelledBookings.map((b) => b.id),
                rejectedExtensions: rejectedExtensions.map((r) => r.id),
            },
        })

        await client.query(
            `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
             SELECT $1, 'booking.cancelled_by_removal', 'booking', id, $2::jsonb
             FROM unnest($3::uuid[]) AS id`,
            [hostId, JSON.stringify({ reason: "vehicle removed" }), cancelledBookings.map((b) => b.id)]
        )

        return { cancelledBookings: cancelledBookings.length }
    })
}
