/**
 * Photos move from a text[] column on vehicles to their own table.
 *
 * Before: POST /vehicles accepted any strings as photos, so a host could put
 * another vehicle's /uploads/... URL on their own listing and then delete it,
 * which unlinked the other host's file. Now a photo row is created only by the
 * upload endpoint, each file belongs to exactly one row (url is UNIQUE), and
 * photos are deleted by row id, never by URL.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE vehicle_photos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      vehicle_id uuid NOT NULL REFERENCES vehicles(id) ON DELETE RESTRICT,
      url text NOT NULL UNIQUE CHECK (url LIKE '/uploads/%'),
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX vehicle_photos_vehicle_id_created_at_index
      ON vehicle_photos (vehicle_id, created_at);
  `);

  // Carry existing photos over, keeping their order. Only files this API
  // stored are kept. If two vehicles list the same file (the bug this
  // migration closes), the vehicle created first keeps it.
  pgm.sql(`
    INSERT INTO vehicle_photos (vehicle_id, url, created_at)
    SELECT v.id, p.url, v.created_at + p.ord * interval '1 millisecond'
    FROM vehicles v
    CROSS JOIN LATERAL unnest(v.photos) WITH ORDINALITY AS p(url, ord)
    WHERE p.url LIKE '/uploads/%'
    ORDER BY v.created_at, v.id, p.ord
    ON CONFLICT (url) DO NOTHING;
  `);

  pgm.dropColumn('vehicles', 'photos');
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE vehicles ADD COLUMN photos text[] NOT NULL DEFAULT '{}'::text[];

    UPDATE vehicles v
    SET photos = p.urls
    FROM (
      SELECT vehicle_id, array_agg(url ORDER BY created_at, id) AS urls
      FROM vehicle_photos
      GROUP BY vehicle_id
    ) p
    WHERE p.vehicle_id = v.id;

    DROP TABLE vehicle_photos;
  `);
};
