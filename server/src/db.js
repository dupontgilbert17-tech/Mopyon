'use strict';

/**
 * Postgres pool. Connection comes from DATABASE_URL.
 *
 * Render's managed Postgres requires TLS: SSL is enabled automatically
 * unless the URL points at localhost (local dev) or DATABASE_SSL=false.
 * rejectUnauthorized:false is used because Render terminates TLS with a
 * certificate the pg driver cannot verify against a local CA bundle —
 * this is the standard setup for Render free Postgres.
 */

const { Pool } = require('pg');

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error(
    'FATAL: DATABASE_URL is not set.\n' +
      'Locally:  DATABASE_URL=postgres://mopyon:mopyon@localhost:5432/mopyon npm start\n' +
      'Render:   set it from the linked Postgres database (render.yaml does this).'
  );
  process.exit(1);
}

const isLocal = /localhost|127\.0\.0\.1/.test(databaseUrl);
const sslDisabled = process.env.DATABASE_SSL === 'false';

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: isLocal || sslDisabled ? false : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX || 10),
});

pool.on('error', (err) => {
  console.error('Unexpected Postgres pool error:', err.message);
});

module.exports = { pool };
