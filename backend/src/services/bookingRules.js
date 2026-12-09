import { HttpError } from "../utils/httpError.js"

// One place for the rules that decide how long a rental may be and what it
// costs, shared by new bookings and extensions so neither can drift.

export const MIN_DAYS = 1
export const MAX_DAYS = 90
const MS_PER_DAY = 24 * 60 * 60 * 1000

// A rental day is any started 24 hours, counted from the start of the period.
export function rentalDays(start, end) {
    return Math.ceil((new Date(end) - new Date(start)) / MS_PER_DAY)
}

// Throws 400 unless the whole period, from the booking's start to its end,
// is between MIN_DAYS and MAX_DAYS long. Extensions pass the original start
// and the requested end, so a booking can never be stretched past the limit.
export function assertRentalDuration(start, end) {
    const days = rentalDays(start, end)

    if (days < MIN_DAYS || days > MAX_DAYS) {
        throw new HttpError(400, `a booking must last between ${MIN_DAYS} and ${MAX_DAYS} days in total`)
    }

    return days
}

export function priceFor(days, pricePerDay) {
    return days * Number(pricePerDay)
}
