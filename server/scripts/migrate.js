'use strict';

/**
 * Applies schema.sql to the database in DATABASE_URL.
 * Usage: npm run migrate   (or: node scripts/migrate.js)
 */

const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('schema applied OK');
  await pool.end();
}

main().catch((err) => {
  console.error('migrate failed:', err.message);
  process.exit(1);
});
