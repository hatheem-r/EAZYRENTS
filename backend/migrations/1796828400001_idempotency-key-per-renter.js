/**
 * Idempotency keys were unique across all renters, so one renter's key could
 * collide with another's, and the race fallback could hand back someone
 * else's booking. Keys are now unique per renter, and the hash of the request
 * they were first used with is stored so a reused key with a different body
 * can be refused instead of silently returning the old booking.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE bookings DROP CONSTRAINT bookings_idempotency_key_key;

    ALTER TABLE bookings
      ADD COLUMN idempotency_request_hash text,
      ADD CONSTRAINT bookings_renter_idempotency_key_unique UNIQUE (renter_id, idempotency_key),
      ADD CONSTRAINT bookings_idempotency_key_length CHECK (char_length(idempotency_key) <= 255);
  `);
};

/**
 * Fails if two renters have used the same key, which the old schema forbade.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE bookings
      DROP CONSTRAINT bookings_idempotency_key_length,
      DROP CONSTRAINT bookings_renter_idempotency_key_unique,
      DROP COLUMN idempotency_request_hash;

    ALTER TABLE bookings ADD CONSTRAINT bookings_idempotency_key_key UNIQUE (idempotency_key);
  `);
};
