/**
 * Async-first database adapter using pg connection pooling
 * Replaces spawnSync with pg.Pool for non-blocking queries
 * Maintains same interface: prepare(sql).all()/get()/run() returning promises
 */

const { Pool, types } = require('pg');
const { spawnSync } = require('child_process');
const { addDbTiming } = require('../middleware/request-metrics-context');

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL is required in .env');
}

// Override DATE type parser (OID 1082) to return plain YYYY-MM-DD strings
// instead of JS Date objects that get timezone-shifted.
types.setTypeParser(1082, (val) => val); // DATE → 'YYYY-MM-DD'

// Override TIMESTAMP type parser (OID 1114) to append 'Z' so it is parsed
// as UTC rather than the Node server's local timezone.
types.setTypeParser(1114, (val) => new Date(val + 'Z')); // TIMESTAMP → UTC Date

// Connection pool with optimized settings
// options '-c timezone=UTC' ensures every connection interprets timestamps as UTC,
// matching the PGTZ=UTC set on the sync psql wrapper in database.js.
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
  options: '-c timezone=UTC',
});

let initialized = false;

// ============ Helper Functions ===================
function normalizeSql(sql) {
  let normalized = String(sql || '').trim();
  if (normalized.endsWith(';')) normalized = normalized.slice(0, -1);
  return normalized;
}

function quoteLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return `'${value.toISOString().replace(/'/g, "''")}'`;
  if (typeof value === 'object') return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

function bindParams(sql, params = []) {
  if (!params || params.length === 0) return sql;

  let paramIndex = 0;
  let inString = false;
  let result = '';

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];

    // Skip `--` line comments outside a string, all the way to the next
    // newline. Without this, a single stray apostrophe in a comment (e.g.
    // "today's") flips `inString` and never flips back, silently
    // desyncing every `?` placeholder for the rest of the query — this
    // took down GET /production/my-tasks for every caller with no error
    // until it was live-tested (found 2026-09-01). Comments are common in
    // these hand-written multi-line queries; the parser needs to actually
    // ignore them, not just hope no one ever writes a contraction in one.
    if (!inString && ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      result += sql.slice(i, nl === -1 ? sql.length : nl);
      i = (nl === -1 ? sql.length : nl) - 1;
      continue;
    }

    if (ch === "'") {
      if (inString && sql[i + 1] === "'") {
        result += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      result += ch;
      continue;
    }

    if (!inString && ch === '?') {
      if (paramIndex >= params.length) {
        throw new Error('Insufficient SQL parameters supplied');
      }
      result += quoteLiteral(params[paramIndex]);
      paramIndex += 1;
      continue;
    }

    result += ch;
  }

  if (paramIndex < params.length) {
    throw new Error('Too many SQL parameters supplied');
  }

  return result;
}

// ============ Sync Wrapper for Schema Setup ===================
function _runSyncQuery(sql) {
  const proc = spawnSync('psql', [DATABASE_URL, '-X', '-q', '-t', '-A', '-c', sql], {
    encoding: 'utf8',
  });

  if (proc.status !== 0) {
    const stderr = (proc.stderr || '').trim();
    const stdout = (proc.stdout || '').trim();
    throw new Error(stderr || stdout || 'PostgreSQL query failed');
  }

  return (proc.stdout || '').trim();
}

// Query execution with connection pooling
async function executeQuery(sql) {
  const startedAt = performance.now();
  const client = await pool.connect();
  try {
    const result = await client.query(sql);
    addDbTiming(performance.now() - startedAt);
    return result;
  } catch (err) {
    addDbTiming(performance.now() - startedAt);
    throw new Error(err.message);
  } finally {
    client.release();
  }
}

// ============ Schema Initialization (Sync) ===================
function ensureTableTimestampColumns(tableName, columns, setDefaultColumns = []) {
  const wrapped = `SELECT COALESCE(json_agg(t), '[]'::json)::text FROM (
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = '${tableName}'
    AND column_name IN (${columns.map((c) => `'${c}'`).join(', ')})
  ) t`;
  
  const output = _runSyncQuery(wrapped);
  let cols = [];
  try {
    cols = output && output !== '[]' ? JSON.parse(output) : [];
  } catch {
    cols = [];
  }

  for (const col of cols) {
    const column = col.column_name;
    const type = String(col.data_type || '').toLowerCase();
    const shouldSetDefault = setDefaultColumns.includes(column);

    if (type === 'date') {
      _runSyncQuery(`ALTER TABLE ${tableName} ALTER COLUMN ${column} TYPE TIMESTAMP USING ${column}::timestamp`);
      if (shouldSetDefault) {
        _runSyncQuery(`ALTER TABLE ${tableName} ALTER COLUMN ${column} SET DEFAULT CURRENT_TIMESTAMP`);
      }
      continue;
    }

    if (type === 'text' || type === 'character varying') {
      _runSyncQuery(`
        ALTER TABLE ${tableName}
        ALTER COLUMN ${column} TYPE TIMESTAMP
        USING (
          CASE
            WHEN ${column} IS NULL OR ${column} = '' THEN NULL
            ELSE ${column}::timestamp
          END
        )
      `);
      if (shouldSetDefault) {
        _runSyncQuery(`ALTER TABLE ${tableName} ALTER COLUMN ${column} SET DEFAULT CURRENT_TIMESTAMP`);
      }
    }
  }
}

function ensureCriticalTimestampColumns() {
  ensureTableTimestampColumns('sales', ['created_at', 'updated_at'], ['created_at', 'updated_at']);
  ensureTableTimestampColumns('payments', ['created_at'], ['created_at']);
  ensureTableTimestampColumns('deliveries', ['created_at', 'updated_at', 'assigned_at', 'pickup_time', 'delivered_time'], ['created_at', 'updated_at']);
  ensureTableTimestampColumns('production_logs', ['created_at'], ['created_at']);
  ensureTableTimestampColumns('attendance', ['clock_in', 'clock_out', 'created_at', 'updated_at'], ['created_at', 'updated_at']);
}

function ensureCompatibilityColumns() {
  try {
    const hasExtension = _runSyncQuery("SELECT 1 FROM pg_extension WHERE extname = 'uuid-ossp'");
    if (!hasExtension) {
      _runSyncQuery('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    }
  } catch {
    // Extension may already exist
  }
}

// ============ Prepared Statement Executor ===================
function createPrepared(sql) {
  const rawSql = String(sql || '');

  return {
    async get(...params) {
      const normalized = normalizeSql(rawSql);
      const statement = bindParams(normalized, params);
      
      try {
        const result = await executeQuery(statement);
        return result.rows[0] || undefined;
      } catch (err) {
        console.error('Query error:', statement, err.message);
        throw err;
      }
    },

    async all(...params) {
      const normalized = normalizeSql(rawSql);
      const statement = bindParams(normalized, params);
      
      try {
        const result = await executeQuery(statement);
        return result.rows;
      } catch (err) {
        console.error('Query error:', statement, err.message);
        throw err;
      }
    },

    async run(...params) {
      const normalized = normalizeSql(rawSql);
      const upper = normalized.toUpperCase();
      let statement = normalized;

      // Add RETURNING for INSERT/UPDATE/DELETE
      if (upper.startsWith('INSERT')) {
        if (!/\bRETURNING\b/i.test(statement)) {
          statement += ' RETURNING id';
        }
      } else if (upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
        if (!/\bRETURNING\b/i.test(statement)) {
          statement += ' RETURNING 1 as _affected';
        }
      }

      const boundStatement = bindParams(statement, params);

      try {
        const result = await executeQuery(boundStatement);
        
        if (upper.startsWith('INSERT')) {
          const rows = result.rows || [];
          return {
            changes: rows.length,
            lastInsertRowid: rows[0]?.id ?? null,
          };
        }

        return {
          changes: result.rowCount || 0,
          lastInsertRowid: null,
        };
      } catch (err) {
        console.error('Query error:', boundStatement, err.message);
        throw err;
      }
    },
  };
}

// ============ Exported API ===================
async function getDb() {
  if (!initialized) {
    try {
      // Test connection
      _runSyncQuery('SELECT 1');
      // Initialize schema
      ensureCriticalTimestampColumns();
      ensureCompatibilityColumns();
      initialized = true;
      console.log('✅ Connected to PostgreSQL (async adapter with pg.Pool)');
    } catch (err) {
      console.error('Database initialization failed:', err.message);
      throw err;
    }
  }

  return {
    prepare(sql) {
      return createPrepared(sql);
    },
    
    async exec(sql) {
      const normalized = normalizeSql(sql);
      await executeQuery(normalized);
    },
    
    transaction(fn) {
      // Simple transaction wrapper
      return async (...args) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(...args);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      };
    },
  };
}

// Real transaction on one pooled connection. Unlike db.transaction() above
// (whose queries go through prepare() on separate pool connections, so they
// are NOT inside its BEGIN/COMMIT), every query made through the `tx`
// passed to fn runs on the same client. tx.prepare(sql) has the same
// get/all/run interface as db.prepare(sql).
async function withTransaction(fn) {
  const client = await pool.connect();
  const tx = {
    inTx: true, // utils/stock-variants.js checks it is inside a real transaction
    prepare(sql) {
      const normalized = normalizeSql(sql);
      return {
        async get(...params) {
          const result = await client.query(bindParams(normalized, params));
          return result.rows[0] || undefined;
        },
        async all(...params) {
          const result = await client.query(bindParams(normalized, params));
          return result.rows;
        },
        async run(...params) {
          const upper = normalized.toUpperCase();
          let statement = normalized;
          if (upper.startsWith('INSERT') && !/\bRETURNING\b/i.test(statement)) statement += ' RETURNING id';
          const result = await client.query(bindParams(statement, params));
          return {
            changes: result.rowCount || 0,
            lastInsertRowid: upper.startsWith('INSERT') ? (result.rows[0]?.id ?? null) : null,
          };
        },
      };
    },
  };
  try {
    await client.query('BEGIN');
    const out = await fn(tx);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}

// ─── withMoneyTx: a real transaction with the sync layer's row shape ───
// Money routes were written for config/database.js, whose db.transaction()
// does nothing (each statement is its own psql process). withMoneyTx runs
// every statement on ONE client inside BEGIN/COMMIT and returns rows exactly
// as the sync layer does (read through json_agg: numbers are numbers,
// timestamps are strings), so moving a route is only `await` and db → tx.
// Each statement runs under its own SAVEPOINT: a statement whose error the
// caller catches and ignores (as some sync code does) leaves the rest of the
// transaction usable, as it was before. An error that escapes fn rolls back
// everything.
function syncShapeSql(sql) {
  let s = normalizeSql(sql)
    .replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP')
    .replace(/date\('now'\)/gi, 'CURRENT_DATE');
  return s;
}

function syncShapeRun(sql) {
  const normalized = syncShapeSql(sql);
  const upper = normalized.toUpperCase();
  const isInsertIgnore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(normalized);
  let statement = normalized.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i, 'INSERT INTO ');
  if (isInsertIgnore) statement += ' ON CONFLICT DO NOTHING';
  if (upper.startsWith('INSERT')) {
    if (!/\bRETURNING\b/i.test(statement)) statement += ' RETURNING id';
    return { statement, mode: 'insert' };
  }
  if (upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
    if (!/\bRETURNING\b/i.test(statement)) statement += ' RETURNING 1 as _affected';
    return { statement, mode: 'mutate' };
  }
  return { statement, mode: 'other' };
}

async function withMoneyTx(fn) {
  const client = await pool.connect();
  let n = 0;
  // Statements run strictly one after another (a queue), so two calls made
  // without awaiting each other can never interleave their savepoints.
  let queue = Promise.resolve();
  const runOne = async (text) => {
    n += 1;
    const sp = `mtx_${n}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const r = await client.query(text);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return r;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw err;
    }
  };
  const guarded = (text) => {
    const p = queue.then(() => runOne(text));
    queue = p.catch(() => {});
    return p;
  };
  const select = async (raw, params) => {
    const statement = bindParams(syncShapeSql(raw), params);
    const r = await guarded(`SELECT COALESCE(json_agg(mtx_row), '[]'::json)::text AS j FROM (${statement}\n) mtx_row`);
    return JSON.parse((r.rows[0] && r.rows[0].j) || '[]');
  };
  const tx = {
    isMoneyTx: true,
    prepare(sql) {
      const raw = String(sql || '');
      return {
        async get(...params) { return (await select(raw, params))[0] || undefined; },
        async all(...params) { return select(raw, params); },
        async run(...params) {
          const { statement, mode } = syncShapeRun(raw);
          const r = await guarded(bindParams(statement, params));
          if (mode === 'insert') {
            const first = r.rows[0] ? r.rows[0].id : null;
            const id = first != null && !Number.isNaN(Number(first)) ? Number(first) : (first ?? null);
            return { changes: r.rowCount || 0, lastInsertRowid: id };
          }
          return { changes: mode === 'mutate' ? (r.rowCount || 0) : 0, lastInsertRowid: null };
        },
      };
    },
  };
  try {
    await client.query('BEGIN');
    const out = await fn(tx);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}

async function closeDb() {
  initialized = false;
  await pool.end();
}

module.exports = { getDb, closeDb, withTransaction, withMoneyTx };
