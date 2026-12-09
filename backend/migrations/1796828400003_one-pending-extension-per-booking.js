/**
 * A booking may have at most one pending extension request. The service
 * already checks this while holding the vehicle lock; this index makes the
 * database refuse a second one from any code path.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // Older code could leave duplicates behind. Keep the newest pending request
  // per booking and reject the rest so the index can be built.
  pgm.sql(`
    UPDATE extension_requests er
    SET status = 'rejected', decided_at = now()
    WHERE er.status = 'pending'
      AND EXISTS (
        SELECT 1 FROM extension_requests newer
        WHERE newer.booking_id = er.booking_id
          AND newer.status = 'pending'
          AND (newer.created_at, newer.id) > (er.created_at, er.id)
      );

    CREATE UNIQUE INDEX extension_requests_one_pending_per_booking
      ON extension_requests (booking_id)
      WHERE status = 'pending';
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql(`DROP INDEX extension_requests_one_pending_per_booking;`);
};
