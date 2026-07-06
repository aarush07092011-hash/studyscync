// db.js - PostgreSQL connection pool
// Uses node-postgres (pg) with a connection pool so multiple requests
// can run concurrent queries without blocking each other.

const { Pool } = require('pg');

// A pool is preferred over a single Client for web servers:
// it reuses connections and exposes .query() as a clean async API.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Optional sensible defaults; tune for your environment
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// Catch unexpected idle-client errors so they don't crash the process.
pool.on('error', (err) => {
  console.error('[db] unexpected error on idle client', err);
});

// Helper: run a parameterised query and return rows.
// Use this everywhere instead of hand-rolled string concatenation
// (which is how SQL injection happens).
async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  const ms = Date.now() - start;
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[db] ${ms}ms  ${text.split('\n')[0].slice(0, 80)}`);
  }
  return result;
}

module.exports = { pool, query };