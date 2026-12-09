/**
 * Database backstop for the .max() limits in the route schemas. The API
 * rejects longer values with a 400 first; these CHECKs make sure no other
 * code path can store them either.
 *
 * Keep the numbers in step with src/validation/limits.js.
 */
const LIMITS = [
  ['users', 'email', 254],
  ['users', 'name', 100],
  ['vehicles', 'make', 50],
  ['vehicles', 'model', 50],
  ['vehicles', 'city', 100],
  ['vehicles', 'description', 2000],
  ['availability_blocks', 'reason', 200],
];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  for (const [table, column, max] of LIMITS) {
    pgm.addConstraint(table, `${table}_${column}_length`, {
      check: `char_length(${column}) <= ${max}`,
    });
  }
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  for (const [table, column] of LIMITS) {
    pgm.dropConstraint(table, `${table}_${column}_length`);
  }
};
