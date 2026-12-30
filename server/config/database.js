const { spawnSync } = require('child_process');
const { addDbTiming } = require('../middleware/request-metrics-context');

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL is required in .env');
}

let initialized = false;

function ensureTableTimestampColumns(tableName, columns, setDefaultColumns = []) {
  const cols = runSelect(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = '${tableName}'
      AND column_name IN (${columns.map((c) => `'${c}'`).join(', ')})
  `);

  for (const col of cols) {
    const column = col.column_name;
    const type = String(col.data_type || '').toLowerCase();
    const shouldSetDefault = setDefaultColumns.includes(column);

    if (type === 'date') {
      runPsql(`ALTER TABLE ${tableName} ALTER COLUMN ${column} TYPE TIMESTAMP USING ${column}::timestamp`);
      if (shouldSetDefault) {
        runPsql(`ALTER TABLE ${tableName} ALTER COLUMN ${column} SET DEFAULT CURRENT_TIMESTAMP`);
      }
      continue;
    }

    if (type === 'text' || type === 'character varying') {
      runPsql(`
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
        runPsql(`ALTER TABLE ${tableName} ALTER COLUMN ${column} SET DEFAULT CURRENT_TIMESTAMP`);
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
  ensureTableTimestampColumns('notifications', ['created_at'], ['created_at']);
}

function hasColumn(tableName, columnName) {
  const cols = runSelect(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = '${tableName}'
      AND column_name = '${columnName}'
  `);

  return cols.length > 0;
}

function ensureColumn(tableName, columnName, definitionSql) {
  if (!hasColumn(tableName, columnName)) {
    runPsql(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql}`);
  }
}

// Widen a column to NUMERIC(precision, scale) ONLY when it isn't already
// that exact type. Guarded the same way the refunds.created_at type change
// below is (an information_schema read first), rather than by a bare
// try/catch: ensureCompatibilityColumns() runs on EVERY boot, and an
// unconditional `ALTER TABLE ... TYPE` takes an ACCESS EXCLUSIVE lock and
// re-does the work each restart even when the column already has the right
// type. Every other schema change in this file is idempotent-by-check
// (ensureColumn -> hasColumn); this keeps type changes consistent with that.
// A missing column is skipped rather than ALTERed into an error, and the
// whole thing stays non-fatal so a boot never dies on a migration.
function ensureNumericPrecision(tableName, columnName, precision, scale) {
  try {
    const cols = runSelect(`
      SELECT data_type, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = '${tableName}'
        AND column_name = '${columnName}'
    `);
    if (cols.length === 0) return; // column not present — nothing to widen
    const col = cols[0];
    const alreadyCorrect = col.data_type === 'numeric'
      && Number(col.numeric_precision) === precision
      && Number(col.numeric_scale) === scale;
    if (alreadyCorrect) return;
    runPsql(`ALTER TABLE ${tableName} ALTER COLUMN ${columnName} TYPE NUMERIC(${precision},${scale})`);
  } catch (_) { /* non-fatal — never block a boot on a migration */ }
}

function renameColumn(tableName, oldName, newName) {
  if (hasColumn(tableName, oldName) && !hasColumn(tableName, newName)) {
    runPsql(`ALTER TABLE ${tableName} RENAME COLUMN ${oldName} TO ${newName}`);
  }
}

function hasAllColumns(tableName, columnNames = []) {
  return columnNames.every((columnName) => hasColumn(tableName, columnName));
}

function ensureIndex(indexName, tableName, indexColumnsSql, requiredColumns = [], whereClause = '') {
  if (!hasAllColumns(tableName, requiredColumns)) {
    return;
  }

  const whereSql = whereClause ? ` WHERE ${whereClause}` : '';
  runPsql(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${tableName} (${indexColumnsSql})${whereSql}`);
}

function ensurePerformanceIndexes() {
  // Notifications
  ensureIndex('idx_notifications_user_read', 'notifications', 'user_id, is_read', ['user_id', 'is_read']);
  ensureIndex('idx_notifications_user_created', 'notifications', 'user_id, created_at DESC', ['user_id', 'created_at']);
  ensureIndex(
    'idx_notifications_unread_user',
    'notifications',
    'user_id, created_at DESC',
    ['user_id', 'is_read', 'created_at'],
    'is_read = 0'
  );
  ensureIndex('idx_notifications_alert_key', 'notifications', 'alert_key', ['alert_key']);
  ensureIndex(
    'idx_notifications_unread_urgent',
    'notifications',
    'user_id',
    ['user_id', 'is_read', 'priority'],
    "is_read = 0 AND priority = 'urgent'"
  );

  // Attendance
  ensureIndex('idx_attendance_user_date', 'attendance', 'user_id, date', ['user_id', 'date']);
  ensureIndex('idx_attendance_location_date', 'attendance', 'location_id, date', ['location_id', 'date']);
  ensureIndex('idx_attendance_date', 'attendance', 'date', ['date']);

  // Production tasks
  ensureIndex('idx_production_tasks_sale', 'production_tasks', 'sale_id', ['sale_id']);
  ensureIndex('idx_production_tasks_sale_item', 'production_tasks', 'sale_item_id', ['sale_item_id']);
  ensureIndex(
    'idx_production_tasks_location_status',
    'production_tasks',
    'location_id, status',
    ['location_id', 'status']
  );

  // Sales
  ensureIndex('idx_sales_location_created_at', 'sales', 'location_id, created_at DESC', ['location_id', 'created_at']);
  ensureIndex('idx_sales_status_created_at', 'sales', 'status, created_at DESC', ['status', 'created_at']);
  ensureIndex(
    'idx_sales_payment_status_created_at',
    'sales',
    'payment_status, created_at DESC',
    ['payment_status', 'created_at']
  );

  // Deliveries
  ensureIndex('idx_deliveries_location_status', 'deliveries', 'location_id, status', ['location_id', 'status']);
  ensureIndex(
    'idx_deliveries_partner_status',
    'deliveries',
    'delivery_partner_id, status',
    ['delivery_partner_id', 'status']
  );

  // Sale items
  ensureIndex('idx_sale_items_product', 'sale_items', 'product_id', ['product_id']);
  ensureIndex('idx_sale_items_material', 'sale_items', 'material_id', ['material_id']);
}

function ensureCoreTables() {
  runPsql(`
    CREATE TABLE IF NOT EXISTS material_categories (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL UNIQUE,
      unit VARCHAR(50) DEFAULT 'pcs',
      has_bundle INTEGER DEFAULT 0,
      default_bundle_size DECIMAL(10,2) DEFAULT 1,
      is_perishable INTEGER DEFAULT 1,
      default_storage VARCHAR(100) DEFAULT 'room_temp',
      is_active INTEGER DEFAULT 1,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS supplier_materials (
      id SERIAL PRIMARY KEY,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      default_price_per_unit DECIMAL(10,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(supplier_id, material_id)
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_supplier_materials_supplier ON supplier_materials(supplier_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_supplier_materials_material ON supplier_materials(material_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS material_transactions (
      id SERIAL PRIMARY KEY,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      type VARCHAR(50) NOT NULL,
      quantity DECIMAL(10,2) NOT NULL,
      unit VARCHAR(50),
      reference_type VARCHAR(50),
      reference_id INTEGER,
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_material_txn_material ON material_transactions(material_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_material_txn_location ON material_transactions(location_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_material_txn_created_at ON material_transactions(created_at)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS daily_stock_logs (
      id SERIAL PRIMARY KEY,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      date DATE NOT NULL,
      opening_stock DECIMAL(10,2) DEFAULT 0,
      stock_in DECIMAL(10,2) DEFAULT 0,
      stock_out DECIMAL(10,2) DEFAULT 0,
      closing_stock DECIMAL(10,2) DEFAULT 0,
      expected_closing DECIMAL(10,2) DEFAULT 0,
      wastage DECIMAL(10,2) DEFAULT 0,
      notes TEXT,
      counted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(material_id, location_id, date)
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_daily_stock_logs_date ON daily_stock_logs(date)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS product_materials (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      quantity DECIMAL(10,2) NOT NULL DEFAULT 1,
      cost_per_unit DECIMAL(10,2) DEFAULT 0,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, material_id)
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_product_materials_product ON product_materials(product_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_product_materials_material ON product_materials(material_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS product_images (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      image_url TEXT NOT NULL,
      is_primary INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_product_images_product ON product_images(product_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_proofs (
      id SERIAL PRIMARY KEY,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      photo_url TEXT,
      latitude DECIMAL(10,7),
      longitude DECIMAL(10,7),
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_collections (
      id SERIAL PRIMARY KEY,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      method VARCHAR(50) DEFAULT 'cash',
      reference_number VARCHAR(255),
      collected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS sale_attachments (
      id SERIAL PRIMARY KEY,
      sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('photo', 'voice_note')),
      file_url TEXT NOT NULL,
      duration_seconds INTEGER,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_attachments_sale ON sale_attachments(sale_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_settlements (
      id SERIAL PRIMARY KEY,
      delivery_partner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      total_amount DECIMAL(10,2) DEFAULT 0,
      total_deliveries INTEGER DEFAULT 0,
      status VARCHAR(50) DEFAULT 'pending',
      notes TEXT,
      settlement_number VARCHAR(100),
      settlement_date DATE,
      period_start DATE,
      period_end DATE,
      successful_deliveries INTEGER DEFAULT 0,
      failed_deliveries INTEGER DEFAULT 0,
      commission_percentage DECIMAL(5,2) DEFAULT 0,
      commission_amount DECIMAL(10,2) DEFAULT 0,
      incentives DECIMAL(10,2) DEFAULT 0,
      deductions DECIMAL(10,2) DEFAULT 0,
      net_amount DECIMAL(10,2) DEFAULT 0,
      payment_status VARCHAR(50) DEFAULT 'pending',
      payment_method VARCHAR(50),
      payment_date DATE,
      verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      verified_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_settlement_items (
      id SERIAL PRIMARY KEY,
      settlement_id INTEGER NOT NULL REFERENCES delivery_settlements(id) ON DELETE CASCADE,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      commission DECIMAL(10,2) DEFAULT 0,
      status VARCHAR(50) DEFAULT 'completed',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_delivery_settlement_items_settlement ON delivery_settlement_items(settlement_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS cash_registers (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      date DATE NOT NULL,
      opened_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      opening_balance DECIMAL(10,2) DEFAULT 0,
      closing_balance DECIMAL(10,2) DEFAULT 0,
      expected_cash DECIMAL(10,2) DEFAULT 0,
      variance DECIMAL(10,2) DEFAULT 0,
      total_cash_sales DECIMAL(10,2) DEFAULT 0,
      total_card_sales DECIMAL(10,2) DEFAULT 0,
      total_upi_sales DECIMAL(10,2) DEFAULT 0,
      total_refunds_cash DECIMAL(10,2) DEFAULT 0,
      notes TEXT,
      opened_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS stock_transfers (
      id SERIAL PRIMARY KEY,
      from_location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      to_location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      quantity DECIMAL(10,2) NOT NULL,
      unit VARCHAR(50) DEFAULT 'pcs',
      status VARCHAR(50) DEFAULT 'initiated',
      notes TEXT,
      initiated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      received_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      method VARCHAR(50) DEFAULT 'cash',
      amount DECIMAL(10,2) NOT NULL,
      reference_number VARCHAR(255),
      received_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql('CREATE INDEX IF NOT EXISTS idx_payments_sale ON payments(sale_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_payments_method ON payments(method)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_stock_transfers_from ON stock_transfers(from_location_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_stock_transfers_to ON stock_transfers(to_location_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_stock_transfers_status ON stock_transfers(status)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS production_logs (
      id SERIAL PRIMARY KEY,
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      quantity DECIMAL(10,2) NOT NULL DEFAULT 0,
      sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
      task_id INTEGER REFERENCES production_tasks(id) ON DELETE SET NULL,
      produced_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql('CREATE INDEX IF NOT EXISTS idx_production_logs_created_at ON production_logs(created_at)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_production_logs_produced_by ON production_logs(produced_by)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS refunds (
      id SERIAL PRIMARY KEY,
      sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      reason TEXT,
      refunded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_refunds_sale ON refunds(sale_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS product_stock (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      quantity DECIMAL(10,2) DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, location_id)
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_product_stock_location ON product_stock(location_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS employee_salaries (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      monthly_salary DECIMAL(10,2) NOT NULL DEFAULT 0,
      salary_type VARCHAR(50) DEFAULT 'monthly',
      notes TEXT,
      effective_from DATE DEFAULT CURRENT_DATE,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  runPsql(`
    CREATE TABLE IF NOT EXISTS salary_history (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      old_salary DECIMAL(10,2) DEFAULT 0,
      new_salary DECIMAL(10,2) DEFAULT 0,
      salary_type VARCHAR(50) DEFAULT 'monthly',
      reason TEXT,
      changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_salary_history_user ON salary_history(user_id)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS salary_payments (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      period_start DATE NOT NULL,
      period_end DATE NOT NULL,
      base_salary DECIMAL(10,2) DEFAULT 0,
      days_worked DECIMAL(10,2) DEFAULT 0,
      days_in_period DECIMAL(10,2) DEFAULT 0,
      hours_worked DECIMAL(10,2) DEFAULT 0,
      late_days INTEGER DEFAULT 0,
      absent_days INTEGER DEFAULT 0,
      leaves_taken INTEGER DEFAULT 0,
      deductions DECIMAL(10,2) DEFAULT 0,
      advances_deducted DECIMAL(10,2) DEFAULT 0,
      bonus DECIMAL(10,2) DEFAULT 0,
      net_amount DECIMAL(10,2) DEFAULT 0,
      payment_method VARCHAR(50) DEFAULT 'cash',
      payment_reference VARCHAR(255),
      status VARCHAR(50) DEFAULT 'paid',
      paid_at TIMESTAMP,
      paid_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_salary_payments_user_period ON salary_payments(user_id, period_start, period_end)');

  // Purchase order line items (separate table instead of JSONB column in purchase_orders)
  runPsql(`
    CREATE TABLE IF NOT EXISTS purchase_order_items (
      id SERIAL PRIMARY KEY,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      expected_quantity DECIMAL(10,2) DEFAULT 0,
      expected_unit VARCHAR(50) DEFAULT 'pieces',
      expected_price_per_unit DECIMAL(10,2) DEFAULT 0,
      received_quantity DECIMAL(10,2) DEFAULT 0,
      received_unit VARCHAR(50),
      actual_price_per_unit DECIMAL(10,2) DEFAULT 0,
      quality VARCHAR(100),
      received_at TIMESTAMP,
      received_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      notes TEXT
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_po_items_order ON purchase_order_items(purchase_order_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_po_items_material ON purchase_order_items(material_id)');

  // Delivery tracking — GPS breadcrumbs from delivery partners
  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_locations (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      delivery_id INTEGER REFERENCES deliveries(id) ON DELETE SET NULL,
      latitude DOUBLE PRECISION NOT NULL,
      longitude DOUBLE PRECISION NOT NULL,
      accuracy DOUBLE PRECISION,
      speed DOUBLE PRECISION,
      heading DOUBLE PRECISION,
      battery_level DOUBLE PRECISION,
      is_moving INTEGER DEFAULT 0,
      recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_delivery_locations_user ON delivery_locations(user_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_delivery_locations_delivery ON delivery_locations(delivery_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_delivery_locations_recorded ON delivery_locations(recorded_at)');

  // Delivery partner daily summary — aggregated from location breadcrumbs
  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_partner_daily (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date DATE NOT NULL DEFAULT CURRENT_DATE,
      total_deliveries INTEGER DEFAULT 0,
      total_distance_km DOUBLE PRECISION DEFAULT 0,
      total_active_minutes DOUBLE PRECISION DEFAULT 0,
      total_idle_minutes DOUBLE PRECISION DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, date)
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_dpd_user_date ON delivery_partner_daily(user_id, date)');

  // delivery_routes — manual grouping tag for dispatch, NOT a routing
  // algorithm (explicitly deferred per spec §9.2). normalized_name strips
  // ALL whitespace + lowercases so "Delhi"/"delhi"/"DeLhi"/" delhi"/
  // "de lhi" all collapse to one row — see spec §8.2 for the trade-off
  // this implies (also collapses e.g. "New Delhi"/"Newdelhi").
  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_routes (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      normalized_name VARCHAR(100) NOT NULL UNIQUE,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      is_active BOOLEAN DEFAULT true,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // delivery_load_checks — packing/manifest checklist, shared between
  // counter-staff (pre-dispatch) and the rider (self-verifying) — ONE
  // set of rows both sides read/write, not two parallel checklists. See
  // spec §9.1.4.
  runPsql(`
    CREATE TABLE IF NOT EXISTS delivery_load_checks (
      id SERIAL PRIMARY KEY,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      sale_item_id INTEGER NOT NULL REFERENCES sale_items(id) ON DELETE CASCADE,
      checked BOOLEAN DEFAULT false,
      checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      checked_at TIMESTAMP,
      UNIQUE(delivery_id, sale_item_id)
    )
  `);

  // Records which surface ticked a load-check row (for example the public slip
  // scan page versus the staff app). Additive, nullable.
  ensureColumn('delivery_load_checks', 'checked_via', 'TEXT');

  // pickup_load_checks — same idea as delivery_load_checks but keyed by sale,
  // for pickup and walk-in orders that have no deliveries row.
  runPsql(`
    CREATE TABLE IF NOT EXISTS pickup_load_checks (
      id SERIAL PRIMARY KEY,
      sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      sale_item_id INTEGER NOT NULL REFERENCES sale_items(id) ON DELETE CASCADE,
      checked BOOLEAN DEFAULT false,
      checked_by INTEGER,
      checked_via TEXT,
      checked_at TIMESTAMP,
      UNIQUE(sale_id, sale_item_id)
    )
  `);

  // Helpers: one-time join tokens (stored as SHA-256 hash) and sale retry safety.
  runPsql(`
    CREATE TABLE IF NOT EXISTS helper_join_tokens (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      created_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Pay visibility (additive): which employees a manager may see pay for.
  runPsql(`
    CREATE TABLE IF NOT EXISTS pay_viewers (
      id SERIAL PRIMARY KEY,
      manager_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      employee_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(manager_id, employee_id)
    )
  `);
  ensureColumn('sales', 'client_ref', 'VARCHAR(64)');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_created_by_client_ref ON sales(created_by, client_ref) WHERE client_ref IS NOT NULL');
  runPsql(`INSERT INTO settings (key, value, description) SELECT 'discount_helper_threshold', COALESCE((SELECT value FROM settings WHERE key = 'discount_manager_threshold'), '20'), 'Largest discount percent a helper can give without a PIN override' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'discount_helper_threshold')`);

  // A2 (2026-11-07): counter staff limit 25%, helper limit 20% (owner 30%
  // for managers unchanged). Runs once, guarded by the discount_limits_v2
  // marker row, and moves only values still on the old default 20, so a
  // limit the owner chose is kept and the owner can set 20 again later.
  runPsql(`INSERT INTO settings (key, value, description) SELECT 'discount_manager_threshold', '25', 'Largest discount percent counter staff can give without a manager' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'discount_manager_threshold')`);
  runPsql(`UPDATE settings SET value = '25' WHERE key = 'discount_manager_threshold' AND TRIM(value) = '20' AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'discount_limits_v2')`);
  runPsql(`INSERT INTO settings (key, value, description) SELECT 'discount_limits_v2', 'done', 'Marker: counter limit moved from 20 to 25 once' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'discount_limits_v2')`);

  // Helper cash bags (additive). held_by marks a helper cash payment kept in
  // the helper bag instead of the register; staff_cash_movements records
  // floats given out of the register and cash handed back into it.
  ensureColumn('payments', 'held_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  runPsql('CREATE INDEX IF NOT EXISTS idx_payments_held_by ON payments(held_by) WHERE held_by IS NOT NULL');
  runPsql(`
    CREATE TABLE IF NOT EXISTS staff_cash_movements (
      id SERIAL PRIMARY KEY,
      location_id INT NOT NULL REFERENCES locations(id),
      staff_id INT NOT NULL REFERENCES users(id),
      type VARCHAR(20) NOT NULL CHECK (type IN ('float_out','handover_in')),
      expected_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      counted_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      settled_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      difference DECIMAL(10,2) NOT NULL DEFAULT 0,
      is_final INTEGER NOT NULL DEFAULT 0,
      register_id INT REFERENCES cash_registers(id) ON DELETE SET NULL,
      recorded_by INT REFERENCES users(id) ON DELETE SET NULL,
      note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_cash_movements_staff_loc_created ON staff_cash_movements(staff_id, location_id, created_at)');
  // C28 (2026-11-05): a float or handover may carry the app's request_id, so
  // a repeat of the same request (lost response, second tap) returns the
  // first result instead of moving the cash twice. Additive and nullable:
  // older rows stay NULL and the unique index ignores them.
  ensureColumn('staff_cash_movements', 'request_id', 'TEXT');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_cash_movements_request ON staff_cash_movements(staff_id, request_id) WHERE request_id IS NOT NULL');

  // GST bills (2026-11-05), all additive. bill_version 2 marks a sale whose
  // lines and totals were worked out by utils/gst.js. Older sales stay NULL.
  ensureColumn('products', 'hsn_code', 'VARCHAR(8)');
  ensureColumn('sale_items', 'hsn_code', 'VARCHAR(8)');
  ensureColumn('sale_items', 'gross_amount', 'NUMERIC(12,2)');
  ensureColumn('sale_items', 'discount_amount', 'NUMERIC(12,2) DEFAULT 0');
  ensureColumn('sale_items', 'taxable_value', 'NUMERIC(12,2)');
  ensureColumn('sale_items', 'cgst_amount', 'NUMERIC(12,2)');
  ensureColumn('sale_items', 'sgst_amount', 'NUMERIC(12,2)');
  ensureColumn('sales', 'bill_version', 'INTEGER');
  ensureColumn('sales', 'round_off', 'NUMERIC(10,2) DEFAULT 0');
  ensureColumn('sales', 'delivery_tax', 'NUMERIC(10,2) DEFAULT 0');
  ensureColumn('sales', 'delivery_tax_rate', 'NUMERIC(5,2)');
  ensureColumn('sales', 'taxable_total', 'NUMERIC(12,2)');
  ensureColumn('sales', 'cgst_total', 'NUMERIC(12,2)');
  ensureColumn('sales', 'sgst_total', 'NUMERIC(12,2)');
  ensureColumn('sales', 'invoice_number', 'VARCHAR(40)');
  ensureColumn('sales', 'invoice_fy', 'VARCHAR(9)');
  ensureColumn('sales', 'buyer_gstin', 'VARCHAR(15)');
  ensureColumn('sales', 'buyer_legal_name', 'VARCHAR(150)');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_invoice_number ON sales(invoice_number) WHERE invoice_number IS NOT NULL');
  ensureColumn('refunds', 'credit_note_number', 'VARCHAR(40)');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_credit_note_number ON refunds(credit_note_number) WHERE credit_note_number IS NOT NULL');
  ensureColumn('locations', 'state_code', 'VARCHAR(2)');
  ensureColumn('locations', 'fssai_number', 'VARCHAR(20)');
  ensureColumn('locations', 'invoice_prefix', 'VARCHAR(12)');
  // Bills on request (2026-11-29), all additive: bill time and day, the new
  // number series prefix per shop, and the buyer address.
  ensureColumn('sales', 'billed_at', 'TEXT');
  ensureColumn('sales', 'billed_by', 'INTEGER');
  ensureColumn('sales', 'bill_date', 'DATE');
  ensureColumn('sales', 'buyer_address', 'TEXT');
  ensureColumn('locations', 'bill_prefix', 'VARCHAR(12)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS invoice_counters (
      series_key VARCHAR(40) NOT NULL,
      fy VARCHAR(9) NOT NULL,
      last_no INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (series_key, fy)
    )
  `);
  const gstSettings = [
    ['gst_delivery_rate', '18', 'GST percent included in delivery charges'],
    ['gst_default_hsn', '', 'HSN code used for custom items and products with none'],
    ['gst_default_rate', '0', 'GST percent used for custom items'],
    ['gst_delivery_sac', '9968', 'SAC code printed on the delivery charge line'],
    ['invoice_series_mode', 'shop', 'shop = one invoice series per shop, all = one series for every shop'],
    ['invoice_prefix', 'INV', 'Start of every invoice number when a shop has none of its own'],
    ['credit_note_prefix', 'CN', 'Start of every credit note number'],
    ['bill_prefix', '', 'Start of every new-series bill number when a shop has none of its own'],
    ['bill_round_off', '0', 'Round the bill total to the nearest rupee (turn on once every counter has the new app)'],
    ['bill_legal_name', '', 'Registered business name printed on the bill'],
    ['bill_pan', '', 'PAN printed on the bill (blank = not printed)'],
    ['bill_show_fields', '{}', 'Which optional lines the bill prints (JSON)'],
    ['bill_terms', '', 'Terms printed at the bottom of the bill'],
  ];
  for (const [k, v, d] of gstSettings) {
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('${k}', '${v}', '${d}') ON CONFLICT (key) DO NOTHING`);
  }
  // Spare bills (2026-11-29, bills PR 2), all additive: numbers kept free
  // at the end of each shop day for paper bills, one row per reserved day,
  // month locks, and payments kept out of every register sum.
  ensureColumn('payments', 'outside_register', 'INTEGER DEFAULT 0');
  runPsql(`
    CREATE TABLE IF NOT EXISTS bill_spares (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL,
      series_key VARCHAR(40) NOT NULL,
      fy VARCHAR(9) NOT NULL,
      invoice_number VARCHAR(20) NOT NULL UNIQUE,
      for_date DATE NOT NULL,
      status VARCHAR(10) NOT NULL DEFAULT 'open',
      sale_id INTEGER,
      note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      filled_by INTEGER,
      filled_at TEXT
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_bill_spares_location_date ON bill_spares(location_id, for_date)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_bill_spares_status_date ON bill_spares(status, for_date)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS bill_spare_days (
      location_id INTEGER NOT NULL,
      for_date DATE NOT NULL,
      spares INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (location_id, for_date)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS bill_locks (
      id SERIAL PRIMARY KEY,
      location_id INTEGER,
      month CHAR(7) NOT NULL,
      locked_by INTEGER,
      locked_at TEXT
    )
  `);
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_locks_location_month ON bill_locks((COALESCE(location_id, 0)), month)');
  runPsql("INSERT INTO settings (key, value, description) VALUES ('bill_spares_per_day', '3', 'Spare bill numbers kept free at the end of each shop day (0-10)') ON CONFLICT (key) DO NOTHING");
  // Managers see what we paid only when the owner turns this on (flow analysis UX-007)
  runPsql("INSERT INTO settings (key, value, description) VALUES ('manager_sees_cost', '0', 'Managers can see product and material cost (0 = no, 1 = yes)') ON CONFLICT (key) DO NOTHING");
  runPsql("INSERT INTO settings (key, value, description) VALUES ('bill_spares_from', '', 'First shop day that gets spare bills; set once by the server') ON CONFLICT (key) DO NOTHING");
  // Quick sale typed amounts (2026-11-10): bill name and HSN, always 0% GST
  runPsql(`INSERT INTO settings (key, value, description) VALUES ('quick_sale_label', 'Fresh Flowers', 'Name on the bill for a Quick sale amount typed with no button picked') ON CONFLICT (key) DO NOTHING`);
  runPsql(`INSERT INTO settings (key, value, description) VALUES ('quick_sale_hsn', '0603', 'HSN code for Quick sale typed amounts and named-amount buttons (billed at 0% GST)') ON CONFLICT (key) DO NOTHING`);
  runPsql(`INSERT INTO settings (key, value, description) SELECT 'helper_cash_mode', 'register', 'Where helper cash goes: register (straight into the drawer) or bag (each helper holds it until handover)' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'helper_cash_mode')`);

  // Ensure partner_id column exists on delivery_settlements
  if (!hasColumn('delivery_settlements', 'partner_id')) {
    runPsql('ALTER TABLE delivery_settlements ADD COLUMN partner_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }

  // Customer management tables
  runPsql(`
    CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255),
      phone VARCHAR(50) UNIQUE,
      email VARCHAR(255),
      birthday DATE,
      anniversary DATE,
      custom_dates JSONB DEFAULT '[]',
      total_spent DECIMAL(12,2) DEFAULT 0,
      credit_balance DECIMAL(12,2) DEFAULT 0,
      notes TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS customer_addresses (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      label VARCHAR(255) DEFAULT 'Home',
      address_line_1 TEXT, -- Replaced address with address_line_1 for consistency
      address_line_2 TEXT,
      city VARCHAR(255),
      state VARCHAR(255),
      pincode VARCHAR(20),
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      is_default INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_addresses_customer ON customer_addresses(customer_id)');
  
  runPsql(`
    CREATE TABLE IF NOT EXISTS special_dates (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      label VARCHAR(255) NOT NULL,
      date DATE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_special_dates_customer ON special_dates(customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_special_dates_date ON special_dates(date)');
  // special_dates.customer_id was created pointing at the unused customers
  // table, but customers live in users, so every insert on production failed
  // the foreign key. Dropped (approved 2026-12-06; production had 0 rows).
  // Dev never had it. Idempotent, like users_role_check below.
  try { runPsql('ALTER TABLE special_dates DROP CONSTRAINT IF EXISTS special_dates_customer_id_fkey'); } catch (_) {}
  // Same for customer_addresses: its customer_id also pointed at the unused
  // customers table, so every address saved for a real customer (users id)
  // failed on production (checkout, profile Add address, old slips). Dropped
  // (approved 2026-12-07; production had 1 row, from the old customers table,
  // left as is). Dev never had it.
  try { runPsql('ALTER TABLE customer_addresses DROP CONSTRAINT IF EXISTS customer_addresses_customer_id_fkey'); } catch (_) {}

  runPsql(`
    CREATE TABLE IF NOT EXISTS sale_drafts (
      id SERIAL PRIMARY KEY,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      context VARCHAR(50) DEFAULT 'checkout',
      order_type VARCHAR(50) DEFAULT 'walk_in',
      customer_name VARCHAR(255),
      customer_phone VARCHAR(20),
      customer_address TEXT,
      item_count INTEGER DEFAULT 0,
      grand_total DECIMAL(10,2) DEFAULT 0,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_created_by ON sale_drafts(created_by)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_location ON sale_drafts(location_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_updated_at ON sale_drafts(updated_at DESC)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      entity_type VARCHAR(50) NOT NULL,
      entity_id INTEGER NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action VARCHAR(50) NOT NULL,
      previous_state JSONB,
      new_state JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)');

  runPsql(`
    CREATE TABLE IF NOT EXISTS order_requests (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      recipient_name VARCHAR(255),
      recipient_phone VARCHAR(20),
      order_type VARCHAR(20) NOT NULL CHECK (order_type IN ('delivery', 'pickup')),
      delivery_address TEXT,
      message TEXT,
      requested_date DATE,
      requested_time VARCHAR(50),
      items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      payment_claimed BOOLEAN DEFAULT false,
      payment_reference VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
      decline_reason TEXT,
      created_sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_order_requests_customer ON order_requests(customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_order_requests_status ON order_requests(status)');
  ensureColumn('order_requests', 'requester_name', 'VARCHAR(80)');
  ensureColumn('order_requests', 'requester_phone', 'VARCHAR(20)');
  ensureColumn('order_requests', 'status_token', 'TEXT');
  ensureColumn('order_requests', 'source', 'TEXT');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_order_requests_status_token ON order_requests(status_token)');

  // ⚡ Note: All other indexes for base tables (products, sales, deliveries, production_tasks, etc.)
  //    are already defined in schema.sql and auto-created via psql migrations.
  //    Only indexes for NEW tables created in ensureCoreTables() are needed here.

  // Seed default material categories if table is empty
  const catCount = runPsql("SELECT COUNT(*) FROM material_categories");
  if (catCount.trim() === '0') {
    const defaultCategories = [
      ['Flowers', 'stems', 1, 20, 1, 'room_temp'],
      ['Ribbons', 'pieces', 0, 1, 0, 'shop'],
      ['Vases', 'pieces', 0, 1, 0, 'warehouse'],
      ['Wrapping Paper', 'sheets', 0, 1, 0, 'shop'],
      ['Floral Foam', 'blocks', 1, 24, 0, 'shop'],
      ['Baskets', 'pieces', 0, 1, 0, 'warehouse'],
      ['Decorative Items', 'pieces', 0, 1, 0, 'shop'],
    ];
    for (const [name, unit, has_bundle, bundle_size, is_perishable, storage] of defaultCategories) {
      runPsql(`INSERT INTO material_categories (name, unit, has_bundle, default_bundle_size, is_perishable, default_storage) VALUES ('${name}', '${unit}', ${has_bundle}, ${bundle_size}, ${is_perishable}, '${storage}') ON CONFLICT (name) DO NOTHING`);
    }
  }
}

function ensureCompatibilityColumns() {
  ensureCoreTables();

  // ─── users (identity/roles/PIN login) ──────────────────────
  ensureColumn('users', 'employee_code', 'TEXT UNIQUE');
  ensureColumn('users', 'pin_hash', 'TEXT');
  ensureColumn('users', 'pin_failed_attempts', 'INTEGER DEFAULT 0');
  ensureColumn('users', 'pin_locked_until', 'TIMESTAMP');
  ensureColumn('users', 'job_title', 'TEXT');
  ensureColumn('users', 'order_request_token', 'VARCHAR(64) UNIQUE');
  // Last day a temporary helper may use the app (shop local date). NULL for everyone else.
  ensureColumn('users', 'access_until', 'DATE');

  // users_role_check (from schema.sql's original 5-role enum) was only ever
  // dropped by hand on the local dev DB when counter_staff/florist_staff
  // were added (sub-project 2, fe5d442) — never codified as a patch here,
  // so production kept enforcing the stale constraint and every attempt to
  // create/promote a user into either new role 500'd there (found live in
  // prod logs 2026-09-10: "violates check constraint users_role_check").
  // Recreate it with the full current role set (routes/users.js VALID_ROLES + 'owner').
  try { runPsql('ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check'); } catch (_) {}
  try {
    runPsql("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('owner', 'manager', 'employee', 'counter_staff', 'florist_staff', 'delivery_partner', 'customer', 'helper'))");
  } catch (err) {
    console.error('users_role_check could not be re-added:', err && err.message);
  }

  ensureColumn('settings', 'updated_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('expenses', 'is_return', 'INTEGER DEFAULT 0');
  // Links a salary-category expense to the actual employee it was paid to —
  // previously pure free text with no structured/queryable link at all.
  // See docs/superpowers/specs/2026-09-16-attendance-shift-payroll-redesign-design.md §4/§9.
  ensureColumn('expenses', 'employee_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  // Links a cash expense to the register session it was paid out of. This
  // column has been read/written by server/routes/expenses.js for a long
  // time (it even carries an explicit "migration pending" fallback for its
  // absence) and is now named by the salary-disburse and advance-approve
  // INSERTs too — but it was never actually codified here, so it only ever
  // existed wherever someone had ALTERed it in by hand. Production's schema
  // comes solely from this patch list on boot: exactly the dev/prod drift
  // that made every refund 500 in production for six months (see CLAUDE.md,
  // "Known structural debt"). Additive and idempotent, same as every other
  // ensureColumn here.
  ensureColumn('expenses', 'register_id', 'INTEGER REFERENCES cash_registers(id) ON DELETE SET NULL');
  // Expense Book: a shared list of named expense items, plus optional
  // item, note, photo and given-to details on each expense. Additive only.
  runPsql(`
    CREATE TABLE IF NOT EXISTS expense_items (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      name_key VARCHAR(80) NOT NULL UNIQUE,
      category VARCHAR(50) NOT NULL,
      usual_amount DECIMAL(10,2),
      pinned BOOLEAN DEFAULT FALSE,
      pin_order INTEGER,
      last_given_to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      last_given_to_name VARCHAR(80),
      merged_into INTEGER REFERENCES expense_items(id) ON DELETE SET NULL,
      is_active BOOLEAN DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  ensureColumn('expenses', 'item_id', 'INTEGER REFERENCES expense_items(id) ON DELETE SET NULL');
  ensureColumn('expenses', 'note', 'TEXT');
  ensureColumn('expenses', 'photo_url', 'TEXT');
  ensureColumn('expenses', 'given_to_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('expenses', 'given_to_name', 'VARCHAR(80)');
  ensureIndex('idx_expenses_item_date', 'expenses', 'item_id, expense_date', ['item_id', 'expense_date']);
  ensureIndex('idx_expenses_location_date', 'expenses', 'location_id, expense_date', ['location_id', 'expense_date']);
  ensureIndex('idx_expenses_given_to', 'expenses', 'given_to_user_id', ['given_to_user_id']);
  ensureColumn('locations', 'gst_number', 'VARCHAR(50)');
  ensureColumn('locations', 'geofence_radius', 'INTEGER DEFAULT 500');
  // Geofencing has never actually fired in this shop (confirmed: zero rows
  // in geofence_events, ever) — root cause is that NUMERIC(10,2) gives a
  // ~1.1km grid at this latitude, wider than the 50m geofence radius it's
  // meant to feed. Widening to NUMERIC(9,6) is lossless for anything
  // already stored (every 2-decimal value fits exactly); it only allows
  // more precise values going forward. Explicitly approved this session —
  // a type change, not additive, per db-migration-safety. Existing values
  // must still be RE-ENTERED with real precision afterward; this migration
  // only changes what the column can hold, not the accuracy of what's in
  // it today.
  // Guarded per-column (see ensureNumericPrecision) so these run once and
  // are a no-op on every boot afterward, instead of taking eight ACCESS
  // EXCLUSIVE locks per restart.
  ensureNumericPrecision('locations', 'latitude', 9, 6);
  ensureNumericPrecision('locations', 'longitude', 9, 6);
  ensureNumericPrecision('attendance', 'clock_in_latitude', 9, 6);
  ensureNumericPrecision('attendance', 'clock_in_longitude', 9, 6);
  ensureNumericPrecision('attendance', 'clock_out_latitude', 9, 6);
  ensureNumericPrecision('attendance', 'clock_out_longitude', 9, 6);
  ensureNumericPrecision('geofence_events', 'latitude', 9, 6);
  ensureNumericPrecision('geofence_events', 'longitude', 9, 6);
  ensureColumn('user_locations', 'is_primary', 'INTEGER DEFAULT 0');
  ensureColumn('production_tasks', 'picked_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('materials', 'min_stock_alert', 'INTEGER DEFAULT 10');
    // Materials: add columns expected by routes but missing from schema.sql
    ensureColumn('materials', 'bundle_size_override', 'DECIMAL(10,2)');
    ensureColumn('materials', 'image_url', 'TEXT');
    ensureColumn('materials', 'created_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');

    // Suppliers: add columns expected by routes but missing from schema.sql
    ensureColumn('suppliers', 'gst_number', 'VARCHAR(50)');
    ensureColumn('suppliers', 'notes', "TEXT DEFAULT ''");
    ensureColumn('suppliers', 'created_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');

    // Sale items: Phase 7 enhancements
    ensureColumn('sale_items', 'special_instructions', 'TEXT');
    ensureColumn('sale_items', 'image_url', 'TEXT');
    ensureColumn('sale_items', 'custom_materials', 'JSONB');
    // For legacy DBs where line_total is NOT generated, add a DEFAULT so INSERT can omit it
    if (hasColumn('sale_items', 'line_total')) {
      try { runPsql('ALTER TABLE sale_items ALTER COLUMN line_total SET DEFAULT 0'); } catch (_) {}
      try { runPsql('ALTER TABLE sale_items ALTER COLUMN line_total DROP NOT NULL'); } catch (_) {}
    }

    // Purchase orders: add columns expected by routes
    ensureColumn('purchase_orders', 'expected_date', 'DATE');
    ensureColumn('purchase_orders', 'expected_time', 'TIME');

    // material_stock: if cost_per_unit NOT NULL exists (from schema.sql), make it nullable
    if (hasColumn('material_stock', 'cost_per_unit')) {
      try { runPsql('ALTER TABLE material_stock ALTER COLUMN cost_per_unit SET DEFAULT 0'); } catch (_) {}
      try { runPsql('ALTER TABLE material_stock ALTER COLUMN cost_per_unit DROP NOT NULL'); } catch (_) {}
    }

    // Fix wrong FK on materials.category_id: schema.sql mistakenly references categories(id)
    // instead of material_categories(id). Drop the wrong constraint so material creation works.
    const wrongMatFk = runSelect(`
      SELECT tc.constraint_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND kcu.table_schema = 'public'
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND ccu.table_schema = 'public'
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND tc.table_name = 'materials'
        AND kcu.column_name = 'category_id'
        AND ccu.table_name = 'categories'
    `);
    for (const row of wrongMatFk) {
      try { runPsql(`ALTER TABLE materials DROP CONSTRAINT "${row.constraint_name}"`); } catch (_) {}
    }

    // Drop over-restrictive CHECK constraint on purchase_orders.status
    // (schema.sql only allows 'pending','received','partial','cancelled' but routes use 'expected','partially_received')
    try { runPsql('ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS purchase_orders_status_check'); } catch (_) {}

    // Production tasks: align status/priority checks with route usage
    // Routes use status: pending|assigned|in_progress|completed|cancelled
    // Routes use priority: normal|urgent (plus legacy low|medium|high)
    try { runPsql('ALTER TABLE production_tasks DROP CONSTRAINT IF EXISTS production_tasks_status_check'); } catch (_) {}
    try { runPsql('ALTER TABLE production_tasks DROP CONSTRAINT IF EXISTS production_tasks_priority_check'); } catch (_) {}
    if (hasColumn('production_tasks', 'status')) {
      runPsql("UPDATE production_tasks SET status = 'pending' WHERE status IS NULL OR status NOT IN ('pending','assigned','in_progress','completed','cancelled')");
    }
    if (hasColumn('production_tasks', 'priority')) {
      runPsql("UPDATE production_tasks SET priority = 'normal' WHERE priority IS NULL OR priority NOT IN ('low','medium','high','normal','urgent')");
    }
    try { runPsql("ALTER TABLE production_tasks ADD CONSTRAINT production_tasks_status_check CHECK(status IN ('pending','assigned','in_progress','completed','cancelled'))"); } catch (_) {}
    try { runPsql("ALTER TABLE production_tasks ADD CONSTRAINT production_tasks_priority_check CHECK(priority IN ('low','medium','high','normal','urgent'))"); } catch (_) {}
  
  // Support ad-hoc items without a product_id
  try { runPsql('ALTER TABLE production_tasks ALTER COLUMN product_id DROP NOT NULL'); } catch (_) {}
  try { runPsql('ALTER TABLE production_logs ALTER COLUMN product_id DROP NOT NULL'); } catch (_) {}
  ensureColumn('products', 'tax_rate_id', 'INTEGER REFERENCES tax_rates(id) ON DELETE SET NULL');
  ensureColumn('products', 'type', "VARCHAR(50) DEFAULT 'standard'");
  ensureColumn('products', 'category', 'VARCHAR(100)');
  ensureColumn('products', 'location_id', 'INTEGER REFERENCES locations(id) ON DELETE SET NULL');
  ensureColumn('products', 'estimated_cost', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('products', 'created_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('tax_rates', 'percentage', 'DECIMAL(5,2) DEFAULT 0');

  ensureColumn('payments', 'reference_number', 'VARCHAR(255)');
  ensureColumn('payments', 'received_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('payments', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');

  ensureColumn('production_logs', 'sale_id', 'INTEGER REFERENCES sales(id) ON DELETE SET NULL');
  ensureColumn('production_logs', 'task_id', 'INTEGER REFERENCES production_tasks(id) ON DELETE SET NULL');
  ensureColumn('production_logs', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');

  ensureColumn('deliveries', 'delivery_partner_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('deliveries', 'assigned_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('deliveries', 'batch_id', 'VARCHAR(100)');
  ensureColumn('deliveries', 'delivery_notes', 'TEXT');
  ensureColumn('deliveries', 'cod_collected', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('deliveries', 'cod_status', "VARCHAR(50) DEFAULT 'pending'");
  ensureColumn('deliveries', 'assigned_at', 'TIMESTAMP');
  ensureColumn('deliveries', 'pickup_time', 'TIMESTAMP');
  ensureColumn('deliveries', 'delivered_time', 'TIMESTAMP');
  ensureColumn('deliveries', 'route_id', 'INTEGER REFERENCES delivery_routes(id) ON DELETE SET NULL');

  ensureColumn('delivery_settlements', 'delivery_partner_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('delivery_settlements', 'verified_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('delivery_settlements', 'verified_at', 'TIMESTAMP');
  ensureColumn('delivery_settlements', 'settlement_number', 'VARCHAR(100)');
  ensureColumn('delivery_settlements', 'settlement_date', 'DATE');
  ensureColumn('delivery_settlements', 'period_start', 'DATE');
  ensureColumn('delivery_settlements', 'period_end', 'DATE');
  ensureColumn('delivery_settlements', 'successful_deliveries', 'INTEGER DEFAULT 0');
  ensureColumn('delivery_settlements', 'failed_deliveries', 'INTEGER DEFAULT 0');
  ensureColumn('delivery_settlements', 'commission_percentage', 'DECIMAL(5,2) DEFAULT 0');
  ensureColumn('delivery_settlements', 'commission_amount', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('delivery_settlements', 'incentives', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('delivery_settlements', 'deductions', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('delivery_settlements', 'net_amount', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('delivery_settlements', 'payment_status', "VARCHAR(50) DEFAULT 'pending'");
  ensureColumn('delivery_settlements', 'payment_method', 'VARCHAR(50)');
  ensureColumn('delivery_settlements', 'payment_date', 'DATE');

  ensureColumn('cash_registers', 'date', 'DATE');
  ensureColumn('cash_registers', 'total_cash_sales', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'total_card_sales', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'total_upi_sales', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'total_refunds_cash', 'DECIMAL(10,2) DEFAULT 0');
  // Counted cash fixed once the close offers to book extra cash (blind count).
  ensureColumn('cash_registers', 'close_count_locked', 'DECIMAL(10,2)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_cash_registers_location_date ON cash_registers(location_id, date)');

  ensureColumn('salary_advances', 'repaid_amount', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('salary_advances', 'date', 'DATE DEFAULT CURRENT_DATE');

  // Traceability between a payroll disbursement (or advance approval,
  // Task 10) and the expenses/register reconciliation row it now also
  // writes.
  ensureColumn('salary_payments', 'expense_id', 'INTEGER REFERENCES expenses(id) ON DELETE SET NULL');

  // salary_advances.status CHECK constraint (from schema.sql) doesn't allow
  // 'repaid', but staff-management.js's payroll auto-deduction and
  // attendance.js's PUT /attendance/salary-advance/:id/repay both write
  // exactly that value. Confirmed absent already on the local dev DB
  // (hand-patched at some point, never codified here) — same
  // "hand-patched dev, prod never got it" pattern as users_role_check
  // elsewhere in this file. Widening only.
  try { runPsql('ALTER TABLE salary_advances DROP CONSTRAINT IF EXISTS salary_advances_status_check'); } catch (_) {}
  try {
    runPsql("ALTER TABLE salary_advances ADD CONSTRAINT salary_advances_status_check CHECK(status IN ('pending', 'approved', 'paid', 'rejected', 'repaid', 'cancelled'))");
  } catch (_) {}

  // ─── Staff money (2026-11-14): advances, shopping money, own pocket ───
  ensureColumn('salary_advances', 'given_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('salary_advances', 'source', 'VARCHAR(30)');
  ensureColumn('salary_advances', 'payment_method', 'VARCHAR(30)');
  ensureColumn('salary_advances', 'location_id', 'INTEGER REFERENCES locations(id) ON DELETE SET NULL');
  // Per-person monthly advance limit (owner sets it). NULL = use the shop limit.
  ensureColumn('employee_salaries', 'advance_limit', 'NUMERIC(10,2)');
  ensureColumn('salary_advances', 'expense_id', 'INTEGER REFERENCES expenses(id) ON DELETE SET NULL');
  // Expense change and remove look up the linked advance by expense_id.
  runPsql('CREATE INDEX IF NOT EXISTS idx_salary_advances_expense ON salary_advances(expense_id)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS staff_money_out (
      id SERIAL PRIMARY KEY,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      amount DECIMAL(10,2) NOT NULL,
      payment_method VARCHAR(30) DEFAULT 'cash',
      register_id INTEGER REFERENCES cash_registers(id) ON DELETE SET NULL,
      given_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      note TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      settled_amount DECIMAL(10,2) DEFAULT 0,
      returned_amount DECIMAL(10,2) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMP,
      close_reason TEXT
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS staff_money_settles (
      id SERIAL PRIMARY KEY,
      money_out_id INTEGER NOT NULL REFERENCES staff_money_out(id) ON DELETE CASCADE,
      bills_amount DECIMAL(10,2) DEFAULT 0,
      returned_amount DECIMAL(10,2) DEFAULT 0,
      returned_method VARCHAR(30),
      register_id INTEGER REFERENCES cash_registers(id) ON DELETE SET NULL,
      settled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS shop_owes (
      id SERIAL PRIMARY KEY,
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      amount DECIMAL(10,2) NOT NULL,
      paid_amount DECIMAL(10,2) DEFAULT 0,
      source VARCHAR(30),
      money_out_id INTEGER REFERENCES staff_money_out(id) ON DELETE SET NULL,
      expense_id INTEGER REFERENCES expenses(id) ON DELETE SET NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMP,
      close_reason TEXT
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS shop_owes_payments (
      id SERIAL PRIMARY KEY,
      owes_id INTEGER NOT NULL REFERENCES shop_owes(id) ON DELETE CASCADE,
      amount DECIMAL(10,2) NOT NULL,
      method VARCHAR(30),
      register_id INTEGER REFERENCES cash_registers(id) ON DELETE SET NULL,
      paid_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  ensureColumn('expenses', 'money_out_id', 'INTEGER REFERENCES staff_money_out(id) ON DELETE SET NULL');
  ensureColumn('expenses', 'paid_by_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_money_out_loc_status ON staff_money_out(location_id, status)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_money_out_user_status ON staff_money_out(user_id, status)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_money_settles_register ON staff_money_settles(register_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_money_settles_out ON staff_money_settles(money_out_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_shop_owes_user_status ON shop_owes(user_id, status)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_shop_owes_payments_register ON shop_owes_payments(register_id)');
  // One own pocket owes line per expense (backstop for two saves at once).
  runPsql("CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_owes_own_pocket_expense ON shop_owes(expense_id) WHERE source = 'own_pocket' AND expense_id IS NOT NULL");
  runPsql('CREATE INDEX IF NOT EXISTS idx_expenses_money_out ON expenses(money_out_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_expenses_paid_by_user ON expenses(paid_by_user_id)');

  // Rider km account: bike meter readings, paid km and settlements. Additive only.
  runPsql(`
    CREATE TABLE IF NOT EXISTS rider_km_settlements (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      cutoff_reading_id INTEGER,
      paid_km DECIMAL(10,1),
      km_amount DECIMAL(10,2),
      petrol_book DECIMAL(10,2),
      petrol_taken DECIMAL(10,2),
      carried_in DECIMAL(10,2),
      supply_held DECIMAL(10,2),
      cod_held DECIMAL(10,2),
      net_amount DECIMAL(10,2),
      action VARCHAR(10) CHECK (action IN ('pay','carry','take','salary','zero')),
      moved_amount DECIMAL(10,2),
      moved_method VARCHAR(10),
      register_id INTEGER REFERENCES cash_registers(id) ON DELETE SET NULL,
      carry_out DECIMAL(10,2),
      expense_id INTEGER REFERENCES expenses(id) ON DELETE SET NULL,
      upi_own_delivery_ids TEXT,
      lines_json JSONB,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      salary_payment_id INTEGER
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS rider_km_readings (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
      kind VARCHAR(10) NOT NULL CHECK (kind IN ('arrive','leave','typed')),
      meter DECIMAL(10,1),
      typed_km DECIMAL(10,1),
      read_at TIMESTAMP NOT NULL,
      note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      settlement_id INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL,
      removed_at TIMESTAMP,
      removed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS rider_km_gap_answers (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      from_reading_id INTEGER NOT NULL REFERENCES rider_km_readings(id),
      to_reading_id INTEGER NOT NULL REFERENCES rider_km_readings(id),
      answer VARCHAR(10) NOT NULL CHECK (answer IN ('typed','none')),
      work_km DECIMAL(10,1),
      answered_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      settlement_id INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL,
      UNIQUE (from_reading_id, to_reading_id)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS rider_km_corrections (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      km DECIMAL(10,1) NOT NULL,
      note TEXT NOT NULL,
      for_date DATE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      settlement_id INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS rider_km_rates (
      id SERIAL PRIMARY KEY,
      rate DECIMAL(10,2) NOT NULL,
      effective_from DATE NOT NULL,
      set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql("INSERT INTO rider_km_rates (rate, effective_from) SELECT 3, '2000-01-01' WHERE NOT EXISTS (SELECT 1 FROM rider_km_rates)");
  runPsql('CREATE INDEX IF NOT EXISTS idx_rider_km_readings_user_read ON rider_km_readings(user_id, read_at)');
  // Meter photo on a reading (required when the rider adds it, optional at the counter).
  ensureColumn('rider_km_readings', 'photo_url', 'TEXT');
  runPsql('CREATE INDEX IF NOT EXISTS idx_rider_km_settlements_user ON rider_km_settlements(user_id, id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_rider_km_settlements_register ON rider_km_settlements(register_id)');
  ensureColumn('users', 'km_usual_home_ride', 'DECIMAL(10,1)');
  ensureColumn('deliveries', 'km_settlement_id', 'INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL');
  ensureColumn('expenses', 'km_settlement_id', 'INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL');
  ensureColumn('staff_money_out', 'km_settlement_id', 'INTEGER REFERENCES rider_km_settlements(id) ON DELETE SET NULL');
  // Which expense item is the rider petrol advance. Flagged once from the
  // item named Petrol; the owner can change it later, so never re-run.
  ensureColumn('expense_items', 'is_rider_petrol', 'BOOLEAN DEFAULT FALSE');
  runPsql(`
    UPDATE expense_items SET is_rider_petrol = TRUE
    WHERE LOWER(REGEXP_REPLACE(name, '\\s+', '', 'g')) = 'petrol'
      AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'rider_petrol_backfilled')
  `);
  runPsql(`INSERT INTO settings (key, value, description) VALUES ('rider_petrol_backfilled', 'done', 'Marker: rider petrol flag backfilled once from the item named Petrol') ON CONFLICT (key) DO NOTHING`);
  runPsql(`INSERT INTO settings (key, value, description) VALUES ('rider_km_required', '0', 'Riders must add a bike meter reading to clock in and out') ON CONFLICT (key) DO NOTHING`);
  for (const [k, v, d] of [
    ['advance_daily_limit', '500', 'Most salary advance one person can get in a day without a manager or owner PIN'],
    ['advance_monthly_limit', '2000', 'Most salary advance one person can get in a month without a manager or owner PIN'],
    ['shopping_money_daily_limit', '1000', 'Most shopping money one person can be handed in a day without a manager or owner PIN'],
    ['shopping_money_late_days', '3', 'Days after which shopping money not yet settled shows as late'],
  ]) {
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('${k}', '${v}', '${d}') ON CONFLICT (key) DO NOTHING`);
  }

  // ─── Staff pay account (PR 4, plan 2026-11-19-pay-account) ─
  // All additive. Existing salary rows default to leaves 0 and cycle day 1
  // and stay off the account (pay_account_from NULL) until the owner moves
  // each person, so todays payroll is unchanged for everyone else.
  ensureColumn('employee_salaries', 'paid_leaves_per_month', 'INTEGER DEFAULT 0');
  ensureColumn('employee_salaries', 'cycle_start_day', 'INTEGER DEFAULT 1');
  ensureColumn('employee_salaries', 'payday', 'INTEGER');
  ensureColumn('employee_salaries', 'pay_start_date', 'DATE');
  ensureColumn('employee_salaries', 'pay_end_date', 'DATE');
  ensureColumn('employee_salaries', 'pay_account_from', 'DATE');
  ensureColumn('employee_salaries', 'next_monthly_salary', 'NUMERIC(10,2)');
  ensureColumn('employee_salaries', 'next_salary_from', 'DATE');
  runPsql(`
    CREATE TABLE IF NOT EXISTS pay_lines (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      cycle_start DATE NOT NULL,
      kind VARCHAR(20) NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      method VARCHAR(20),
      expense_id INTEGER,
      salary_payment_id INTEGER,
      register_id INTEGER,
      location_id INTEGER,
      reason TEXT,
      advance_ids TEXT,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_pay_lines_user_cycle ON pay_lines(user_id, cycle_start)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS pay_cycles (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      cycle_start DATE NOT NULL,
      cycle_end DATE NOT NULL,
      locked_at TIMESTAMP,
      locked_by INTEGER,
      leave_choice VARCHAR(10),
      leave_carried NUMERIC(5,1) DEFAULT 0,
      closing_balance NUMERIC(10,2),
      snapshot TEXT,
      UNIQUE(user_id, cycle_start)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS pay_day_marks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      date DATE NOT NULL,
      mark VARCHAR(10) NOT NULL,
      set_by INTEGER,
      set_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, date)
    )
  `);
  // Salary steps (final review C1): the salary from a pay month on. The
  // salary for a month is the latest step on or before its start; with no
  // step, the old monthly_salary and next_* columns still decide.
  runPsql(`
    CREATE TABLE IF NOT EXISTS pay_salary_steps (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      from_date DATE NOT NULL,
      monthly_salary NUMERIC(10,2) NOT NULL,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(user_id, from_date)
    )
  `);
  // Staff loans (staff pay PR 5): money lent to staff, taken back by monthly
  // loan_cut lines in the pay month. status: open, repaid, written_off.
  runPsql(`
    CREATE TABLE IF NOT EXISTS staff_loans (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      amount NUMERIC(10,2) NOT NULL,
      instalment NUMERIC(10,2) NOT NULL,
      start_cycle DATE NOT NULL,
      status VARCHAR(12) NOT NULL DEFAULT 'open',
      from_advance_id INTEGER,
      method VARCHAR(20),
      expense_id INTEGER,
      register_id INTEGER,
      location_id INTEGER,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      closed_at TIMESTAMP,
      closed_by INTEGER,
      close_how VARCHAR(12),
      close_amount NUMERIC(10,2),
      close_expense_id INTEGER,
      close_reason TEXT
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_staff_loans_user ON staff_loans(user_id)');
  ensureColumn('pay_lines', 'loan_id', 'INTEGER');
  ensureColumn('salary_advances', 'loan_id', 'INTEGER');
  ensureColumn('staff_loans', 'client_ref', 'VARCHAR(64)');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_loans_client_ref ON staff_loans(user_id, client_ref) WHERE client_ref IS NOT NULL');

  ensureColumn('product_materials', 'notes', 'TEXT');
  ensureColumn('product_materials', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
  ensureColumn('product_images', 'sort_order', 'INTEGER DEFAULT 0');

  // ─── purchase_order_items ───────────────────────────────
  ensureColumn('purchase_order_items', 'actual_price_per_unit', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('purchase_order_items', 'received_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('purchase_order_items', 'received_at', 'TIMESTAMP');
  ensureColumn('purchase_order_items', 'received_quality', 'VARCHAR(100)');
  if (hasColumn('purchase_order_items', 'quality') && hasColumn('purchase_order_items', 'received_quality')) {
    runPsql('UPDATE purchase_order_items SET received_quality = COALESCE(received_quality, quality)');
  }

  // ─── refunds ────────────────────────────────────────────
  // requested_by/approved_by were added to the local dev DB by hand at some
  // point and never codified here — the INSERT in routes/sales.js's refund
  // route (search "INSERT INTO refunds") has required both since commit
  // c5b865e9 (2026-03-08), so every refund attempt in production has 500'd
  // ("column requested_by of relation refunds does not exist", found live
  // in prod logs 2026-09-10) — no refund has ever actually been recorded
  // there. Both requester and approver are the same person in this app's
  // single-step refund flow (see the route), same as refunded_by already was.
  ensureColumn('refunds', 'requested_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('refunds', 'approved_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('refunds', 'refund_method', 'VARCHAR(50)');
  ensureColumn('refunds', 'status', "VARCHAR(50) DEFAULT 'processed'");
  ensureColumn('refunds', 'processed_at', 'TIMESTAMP');
  if (hasColumn('refunds', 'created_at') && hasColumn('refunds', 'processed_at')) {
    runPsql('UPDATE refunds SET processed_at = COALESCE(processed_at, created_at) WHERE processed_at IS NULL');
  }
  if (hasColumn('refunds', 'status')) {
    runPsql("UPDATE refunds SET status = COALESCE(status, 'processed')");
  }
  // refunds.created_at was DATE (no time-of-day) — every other financial
  // table register accounting depends on (payments, expenses,
  // delivery_settlements) correctly uses TIMESTAMP. PUT /sales/register/close
  // recalculates each session's totals by filtering created_at against a
  // precise session-start timestamp; a DATE column can't distinguish "this
  // session" from "earlier the same day," so a second same-day register
  // session (shift changes, explicitly supported — see POST /register/open's
  // "allows multiple per day" comment) can silently absorb an earlier
  // session's refunds into its own discrepancy figure. Confirmed live via a
  // real multi-session test (₹600 of refunds from a closed session leaked
  // into the next one's recalculation). Widening DATE->TIMESTAMP is
  // lossless — existing values just gain a 00:00:00 time component, no
  // data loss, no backfill needed (2026-09-01).
  const refundsCreatedAtType = runSelect(`
    SELECT data_type FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'refunds' AND column_name = 'created_at'
  `);
  if (refundsCreatedAtType.length > 0 && refundsCreatedAtType[0].data_type === 'date') {
    runPsql('ALTER TABLE refunds ALTER COLUMN created_at TYPE TIMESTAMP');
  }

  if (hasColumn('deliveries', 'cod_amount') && hasColumn('deliveries', 'cod_collected')) {
    runPsql("UPDATE deliveries SET cod_collected = COALESCE(cod_collected, 0)");
  }
  if (hasColumn('salary_advances', 'amount') && hasColumn('salary_advances', 'repaid_amount')) {
    runPsql("UPDATE salary_advances SET repaid_amount = COALESCE(repaid_amount, 0)");
  }
  ensureColumn('employee_shifts', 'days_of_week', "JSONB DEFAULT '[0,1,2,3,4,5]'::jsonb");
  ensureColumn('employee_shifts', 'shift_segments', 'JSONB');
  ensureColumn('employee_shifts', 'created_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');

  if (hasColumn('deliveries', 'partner_id')) {
    runPsql('UPDATE deliveries SET delivery_partner_id = COALESCE(delivery_partner_id, partner_id)');
  }
  if (hasColumn('delivery_settlements', 'partner_id')) {
    runPsql('UPDATE delivery_settlements SET delivery_partner_id = COALESCE(delivery_partner_id, partner_id)');
  }

  if (hasColumn('locations', 'geofence_radius_meters')) {
    runPsql('UPDATE locations SET geofence_radius = COALESCE(geofence_radius, geofence_radius_meters, 500)');
  }

  if (hasColumn('materials', 'warning_stock')) {
    runPsql('UPDATE materials SET min_stock_alert = COALESCE(min_stock_alert, warning_stock, 10)');
  }

  if (hasColumn('tax_rates', 'rate')) {
    runPsql('UPDATE tax_rates SET percentage = COALESCE(percentage, rate, 0)');
  }

  runPsql('ALTER TABLE locations ALTER COLUMN geofence_radius SET DEFAULT 500');
  runPsql('ALTER TABLE materials ALTER COLUMN min_stock_alert SET DEFAULT 10');

  // ─── material_stock ───────────────────────────────────────
  ensureColumn('material_stock', 'last_counted_at', 'TIMESTAMP');

  // ─── sales ───────────────────────────────────────────────
  ensureColumn('sales', 'payment_mode', "VARCHAR(50) DEFAULT 'pay_now'");
  ensureColumn('sales', 'discount_type', 'VARCHAR(50)');
  ensureColumn('sales', 'discount_approved_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('sales', 'sender_customer_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('sales', 'receiver_customer_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('sales', 'receiver_name', "VARCHAR(255) DEFAULT ''");
  ensureColumn('sales', 'receiver_phone', "VARCHAR(20) DEFAULT ''");
  ensureColumn('sales', 'sender_same_as_receiver', 'INTEGER DEFAULT 0');
  ensureColumn('sales', 'channel', "TEXT");
  // channel = 'other_app': the app's name as staff typed it ("Swiggy"). NULL otherwise.
  ensureColumn('sales', 'channel_detail', 'VARCHAR(60)');
  ensureColumn('sales', 'priority', "TEXT DEFAULT 'normal'");
  ensureColumn('sales', 'vendor_name', 'VARCHAR(150)');
  // Quick sale: how a sale was entered (quick, close_topup) and who undid it
  ensureColumn('sales', 'entry_mode', 'VARCHAR(20)');
  ensureColumn('sales', 'undone_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  ensureColumn('sales', 'undone_at', 'TIMESTAMP');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sales_location_entry_mode_created ON sales(location_id, entry_mode, created_at)');
  // Product labels: short scan code, open-price flag, hint text, one-off flag
  ensureColumn('products', 'label_code', 'VARCHAR(8)');
  ensureColumn('products', 'price_mode', "VARCHAR(10) DEFAULT 'fixed'");
  ensureColumn('products', 'price_hint', 'VARCHAR(120)');
  ensureColumn('products', 'is_one_off', 'INTEGER DEFAULT 0');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_label_code ON products(label_code)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS product_options (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      label VARCHAR(60) NOT NULL,
      price DECIMAL(10,2) NOT NULL,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_product_options_product ON product_options(product_id)');
  // Staff sales tracking: who sold the sale (NULL on old rows)
  ensureColumn('sales', 'sold_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sales_sold_by_created ON sales(sold_by, created_at)');
  // Optional per-item attachment scoping: NULL = order-level (existing behavior
  // unchanged), set = this photo/voice note belongs to one specific line item.
  ensureColumn('sale_attachments', 'sale_item_id', 'INTEGER REFERENCES sale_items(id) ON DELETE CASCADE');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_attachments_item ON sale_attachments(sale_item_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON sales(customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sales_sender_customer ON sales(sender_customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sales_receiver_customer ON sales(receiver_customer_id)');
  ensureColumn('sale_drafts', 'location_id', 'INTEGER REFERENCES locations(id) ON DELETE SET NULL');
  ensureColumn('sale_drafts', 'context', "VARCHAR(50) DEFAULT 'checkout'");
  ensureColumn('sale_drafts', 'order_type', "VARCHAR(50) DEFAULT 'walk_in'");
  ensureColumn('sale_drafts', 'customer_name', 'VARCHAR(255)');
  ensureColumn('sale_drafts', 'customer_phone', 'VARCHAR(20)');
  ensureColumn('sale_drafts', 'customer_address', 'TEXT');
  ensureColumn('sale_drafts', 'item_count', 'INTEGER DEFAULT 0');
  ensureColumn('sale_drafts', 'grand_total', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('sale_drafts', 'payload', "JSONB DEFAULT '{}'::jsonb");
  ensureColumn('sale_drafts', 'updated_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_created_by ON sale_drafts(created_by)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_location ON sale_drafts(location_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_drafts_updated_at ON sale_drafts(updated_at DESC)');
  // Drop over-restrictive status check (routes use 'preparing', 'completing' etc.)
  try { runPsql('ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_status_check'); } catch (_) {}

  // ─── cash_registers ──────────────────────────────────────
  // VPS table was created from schema.sql which uses different column names:
  // opening_amount→opening_balance, opening_time→opened_at, closing_time→closed_at etc.
  ensureColumn('cash_registers', 'closed_at', 'TIMESTAMP');
  ensureColumn('cash_registers', 'opened_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
  ensureColumn('cash_registers', 'opening_balance', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'closing_balance', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'opening_amount', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'closing_amount', 'DECIMAL(10,2)');
  ensureColumn('cash_registers', 'opening_time', 'TIMESTAMP');
  ensureColumn('cash_registers', 'closing_time', 'TIMESTAMP');
  ensureColumn('cash_registers', 'status', "VARCHAR(50) DEFAULT 'open'");
  ensureColumn('cash_registers', 'expected_cash', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'actual_cash', 'DECIMAL(10,2)');
  ensureColumn('cash_registers', 'discrepancy', 'DECIMAL(10,2) DEFAULT 0');
  ensureColumn('cash_registers', 'closing_notes', 'TEXT');
  try { runPsql('ALTER TABLE cash_registers ALTER COLUMN opening_time DROP NOT NULL'); } catch (_) {}
  try { runPsql('ALTER TABLE cash_registers ALTER COLUMN opening_amount SET DEFAULT 0'); } catch (_) {}
  try { runPsql("ALTER TABLE cash_registers ALTER COLUMN status SET DEFAULT 'open'"); } catch (_) {}
  // Backfill cash_registers from old column names
  if (hasColumn('cash_registers', 'opening_time')) {
    runPsql('UPDATE cash_registers SET opened_at = COALESCE(opened_at, opening_time) WHERE opened_at IS NULL');
    runPsql('UPDATE cash_registers SET date = COALESCE(date, DATE(opening_time)) WHERE date IS NULL');
  }
  if (hasColumn('cash_registers', 'closing_time')) {
    runPsql('UPDATE cash_registers SET closed_at = COALESCE(closed_at, closing_time) WHERE closed_at IS NULL');
  }
  if (hasColumn('cash_registers', 'opening_amount')) {
    runPsql('UPDATE cash_registers SET opening_balance = COALESCE(NULLIF(opening_balance, 0), opening_amount, 0)');
    runPsql('UPDATE cash_registers SET opening_amount = COALESCE(opening_amount, opening_balance, 0)');
  }
  if (hasColumn('cash_registers', 'opened_at') && hasColumn('cash_registers', 'opening_time')) {
    if (hasColumn('cash_registers', 'created_at')) {
      runPsql('UPDATE cash_registers SET opening_time = COALESCE(opening_time, opened_at, created_at, CURRENT_TIMESTAMP)');
    } else {
      runPsql('UPDATE cash_registers SET opening_time = COALESCE(opening_time, opened_at, CURRENT_TIMESTAMP)');
    }
  }
  if (hasColumn('cash_registers', 'closed_at') && hasColumn('cash_registers', 'closing_time')) {
    runPsql('UPDATE cash_registers SET closing_time = COALESCE(closing_time, closed_at) WHERE closing_time IS NULL');
  }

  // ─── locations ───────────────────────────────────────────
  ensureColumn('locations', 'type', "VARCHAR(50) DEFAULT 'shop'");
  runPsql("UPDATE locations SET type = 'shop' WHERE type IS NULL");

  // ─── delivery_settlements ─────────────────────────────────
  ensureColumn('delivery_settlements', 'status', "VARCHAR(50) DEFAULT 'pending'");

  // ─── expenses ─────────────────────────────────────────────
  // Make expense_number nullable so routes that don't generate it don't fail
  // ─── customer_addresses ──────────────────────────────────
  ensureColumn('customer_addresses', 'address_line_1', 'TEXT');
  ensureColumn('customer_addresses', 'address_line_2', 'TEXT');
  ensureColumn('customer_addresses', 'address', 'TEXT');

  // Sync credit_payments column with VPS/schema.sql
  renameColumn('credit_payments', 'method', 'payment_method');
  renameColumn('credit_payments', 'received_by', 'recorded_by');
  ensureColumn('credit_payments', 'location_id', 'INTEGER REFERENCES locations(id)');
  // Additive (2026-10-31): the order a dues payment was taken together with at
  // checkout, so Sale Details can show it. NULL for every older row.
  ensureColumn('credit_payments', 'collected_with_sale_id', 'INTEGER REFERENCES sales(id) ON DELETE SET NULL');
  // Payroll tab attendance edits: who changed a day, when, and why.
  ensureColumn('attendance', 'edited_by', 'INTEGER');
  ensureColumn('attendance', 'edited_at', 'TIMESTAMP');
  ensureColumn('attendance', 'edit_note', 'TEXT');

  // Urgent alerts: priority is urgent or normal; rows with the same alert_key
  // are one alert, cleared for the whole shop by one tap. Old rows keep
  // normal and NULL.
  ensureColumn('notifications', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  ensureColumn('notifications', 'alert_key', 'TEXT');
  ensureColumn('deliveries', 'late_alerted_at', 'TIMESTAMP');

  // Customer history and reminders (2026-12-06), all additive. Old delivery
  // slips, spreadsheet imports, reminder actions and occasion tags on sales.
  // customer_slip_imports comes first because customer_slips points at it.
  runPsql(`
    CREATE TABLE IF NOT EXISTS customer_slip_imports (
      id SERIAL PRIMARY KEY,
      file_name TEXT,
      status VARCHAR(20) DEFAULT 'draft',
      rows_json JSONB,
      mapping_json JSONB,
      date_order VARCHAR(3),
      counts_json JSONB,
      created_customer_ids JSONB DEFAULT '[]',
      renamed_json JSONB DEFAULT '[]',
      shared_set_ids JSONB DEFAULT '[]',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      committed_at TIMESTAMP,
      undone_at TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS customer_slips (
      id SERIAL PRIMARY KEY,
      sender_customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      receiver_customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      sender_name TEXT,
      sender_phone_raw TEXT,
      receiver_name TEXT,
      receiver_phone_raw TEXT,
      relation TEXT,
      address TEXT,
      occasion VARCHAR(40),
      occasion_label TEXT,
      occasion_guessed INTEGER DEFAULT 0,
      occasion_yearly INTEGER DEFAULT 0,
      slip_date DATE,
      year_unknown INTEGER DEFAULT 0,
      card_message TEXT,
      items_text TEXT,
      amount NUMERIC(12,2),
      note TEXT,
      dup_key TEXT,
      sender_clash INTEGER DEFAULT 0,
      receiver_clash INTEGER DEFAULT 0,
      review_status VARCHAR(20) DEFAULT 'ok',
      import_batch_id INTEGER REFERENCES customer_slip_imports(id) ON DELETE SET NULL,
      created_address_id INTEGER,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_sender ON customer_slips (sender_customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_receiver ON customer_slips (receiver_customer_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_date ON customer_slips (slip_date)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_batch ON customer_slips (import_batch_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_dup_key ON customer_slips (dup_key)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_slips_review ON customer_slips (review_status)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS customer_slip_mappings (
      header_key TEXT PRIMARY KEY,
      mapping_json JSONB NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS customer_reminder_actions (
      id SERIAL PRIMARY KEY,
      reminder_key TEXT NOT NULL,
      year INTEGER NOT NULL,
      action VARCHAR(20) NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_customer_reminder_actions_key_year ON customer_reminder_actions (reminder_key, year)');
  ensureColumn('users', 'is_shared_phone', 'INTEGER DEFAULT 0');
  ensureColumn('sales', 'occasion', 'VARCHAR(40)');
  ensureColumn('sales', 'occasion_label', 'TEXT');
  ensureColumn('sales', 'occasion_yearly', 'INTEGER DEFAULT 0');
  // Phone match key: last 10 digits when the number carries a 91 or 0 prefix.
  // Same expression as the phone-key helper (Task 2 adds it and a parity test).
  runPsql(`CREATE INDEX IF NOT EXISTS idx_users_phone_key ON users ((CASE WHEN length(regexp_replace(phone, '\\D', '', 'g')) > 10 AND (regexp_replace(phone, '\\D', '', 'g') LIKE '91%' OR regexp_replace(phone, '\\D', '', 'g') LIKE '0%') THEN right(regexp_replace(phone, '\\D', '', 'g'), 10) ELSE regexp_replace(phone, '\\D', '', 'g') END)) WHERE role = 'customer'`);
  {
    const { DEFAULT_TEMPLATES } = require('../utils/reminder-messages');
    const reminderSettings = [
      ['reminder_lead_days', '5', 'How many days before an occasion it shows on the Reminders list'],
      ['gone_quiet_months', '6', 'Months without an order before a customer shows as gone quiet'],
      ['reminder_template_sender', DEFAULT_TEMPLATES.sender, 'WhatsApp wording for reminding the person who ordered'],
      ['reminder_template_receiver', DEFAULT_TEMPLATES.receiver, 'WhatsApp wording for wishing the person who received flowers'],
      ['reminder_template_quiet', DEFAULT_TEMPLATES.quiet, 'WhatsApp wording for a customer who has gone quiet'],
      ['festival_dates', '{}', 'Festival dates by year (JSON)'],
    ];
    for (const [k, v, d] of reminderSettings) {
      runPsql(`INSERT INTO settings (key, value, description) VALUES (${quoteLiteral(k)}, ${quoteLiteral(v)}, ${quoteLiteral(d)}) ON CONFLICT (key) DO NOTHING`);
    }
  }

  // Photo gallery (2026-12-08), all additive. Created_by stays a plain INTEGER
  // like the neighbouring tables. cover_media_id has no foreign key so the
  // designs and media tables do not point at each other.
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_types (
      id SERIAL PRIMARY KEY,
      name VARCHAR(60) NOT NULL,
      code_prefix VARCHAR(10) UNIQUE NOT NULL,
      next_number INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1
    )
  `);
  {
    const galleryTypes = [['Tray', 'TR', 1], ['Balloon', 'BL', 2], ['Rose bouquet', 'BQ', 3], ['Car decoration', 'CR', 4], ['Jaimala', 'JM', 5], ['Other', 'OT', 6]];
    for (const [name, prefix, order] of galleryTypes) {
      runPsql(`INSERT INTO gallery_types (name, code_prefix, next_number, sort_order) VALUES (${quoteLiteral(name)}, ${quoteLiteral(prefix)}, 1, ${order}) ON CONFLICT (code_prefix) DO NOTHING`);
    }
  }
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_designs (
      id SERIAL PRIMARY KEY,
      type_id INTEGER NOT NULL REFERENCES gallery_types(id),
      code VARCHAR(20) UNIQUE NOT NULL,
      title TEXT,
      cover_media_id INTEGER,
      is_best INTEGER DEFAULT 0,
      price_min NUMERIC(10,2),
      price_max NUMERIC(10,2),
      price_note TEXT,
      share_count INTEGER DEFAULT 0,
      merged_into_id INTEGER,
      archived_at TIMESTAMP,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_media (
      id SERIAL PRIMARY KEY,
      design_id INTEGER NOT NULL REFERENCES gallery_designs(id) ON DELETE CASCADE,
      kind VARCHAR(10) NOT NULL CHECK (kind IN ('photo','video')),
      sort_order INTEGER DEFAULT 0,
      hq_path TEXT,
      display_path TEXT,
      thumb_path TEXT,
      poster_path TEXT,
      video_path TEXT,
      share_path TEXT,
      sha256 VARCHAR(64) UNIQUE NOT NULL,
      phash VARCHAR(16),
      width INTEGER,
      height INTEGER,
      bytes BIGINT,
      duration_seconds NUMERIC(8,2),
      taken_at TIMESTAMP,
      uploaded_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      near_duplicate_of INTEGER
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_tags (
      id SERIAL PRIMARY KEY,
      tag_group VARCHAR(20) NOT NULL,
      name VARCHAR(60) NOT NULL
    )
  `);
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_gallery_tags_group_name ON gallery_tags (tag_group, LOWER(name))');
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_design_tags (
      design_id INTEGER NOT NULL REFERENCES gallery_designs(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES gallery_tags(id) ON DELETE CASCADE,
      PRIMARY KEY (design_id, tag_id)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_links (
      id SERIAL PRIMARY KEY,
      token VARCHAR(64) UNIQUE NOT NULL,
      title TEXT,
      created_by INTEGER,
      expires_at TIMESTAMP,
      disabled_at TIMESTAMP,
      view_count INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_link_designs (
      link_id INTEGER NOT NULL REFERENCES gallery_links(id) ON DELETE CASCADE,
      design_id INTEGER NOT NULL REFERENCES gallery_designs(id) ON DELETE CASCADE,
      sort_order INTEGER DEFAULT 0,
      PRIMARY KEY (link_id, design_id)
    )
  `);
  ensureColumn('sale_items', 'gallery_design_id', 'INTEGER');
  ensureColumn('gallery_designs', 'deleted_at', 'TIMESTAMP');
  ensureColumn('gallery_media', 'wm_thumb_path', 'TEXT');
  ensureColumn('gallery_media', 'wm_display_path', 'TEXT');
  ensureColumn('gallery_media', 'wm_version', 'TEXT');
  ensureColumn('gallery_media', 'share_wm_version', 'TEXT');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_designs_type ON gallery_designs (type_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_designs_merged ON gallery_designs (merged_into_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_media_design ON gallery_media (design_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_design_tags_tag ON gallery_design_tags (tag_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_link_designs_link ON gallery_link_designs (link_id)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_sale_items_gallery_design ON sale_items (gallery_design_id)');
  {
    const gallerySettings = [
      ['gallery_whatsapp_number', '', 'Shop WhatsApp number used by the gallery Ask price button'],
      ['gallery_watermark_logo', '', 'Relative path of the logo stamped on shared gallery photos (empty = shop name text)'],
      ['gallery_watermark_on', '1', 'Stamp a faint watermark on gallery photos shown to customers: 1 on, 0 off'],
      ['gallery_link_default_days', '30', 'Days a gallery link stays open by default'],
      ['gallery_min_free_disk_mb', '2048', 'Gallery uploads stop when free disk space is below this many MB'],
    ];
    for (const [k, v, d] of gallerySettings) {
      runPsql(`INSERT INTO settings (key, value, description) VALUES (${quoteLiteral(k)}, ${quoteLiteral(v)}, ${quoteLiteral(d)}) ON CONFLICT (key) DO NOTHING`);
    }
  }

  // Paste WhatsApp order (spec 2026-12-10): owner-only vendors, learned
  // words, and the open balance / owner claim columns on sales. All additive.
  runPsql(`
    CREATE TABLE IF NOT EXISTS vendors (
      id SERIAL PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      phone VARCHAR(20),
      note TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_vendors_name_unique ON vendors (LOWER(BTRIM(name)))');
  runPsql(`
    CREATE TABLE IF NOT EXISTS paste_order_words (
      id SERIAL PRIMARY KEY,
      phrase VARCHAR(60) NOT NULL,
      meaning VARCHAR(20) NOT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_paste_order_words_phrase ON paste_order_words (LOWER(phrase))');
  ensureColumn('sales', 'balance_open', 'INTEGER DEFAULT 0');
  ensureColumn('sales', 'vendor_id', 'INTEGER REFERENCES vendors(id) ON DELETE SET NULL');
  ensureColumn('sales', 'vendor_order_ref', 'VARCHAR(80)');
  ensureColumn('sales', 'owner_paid_claim_at', 'TIMESTAMP');
  ensureColumn('sales', 'owner_paid_claim_by', 'INTEGER REFERENCES users(id) ON DELETE SET NULL');
  // The part of a refund given back out of owner money (payments kept
  // outside the register). NULL on older rows means none of it was.
  // No register sum takes this part.
  ensureColumn('refunds', 'owner_amount', 'DECIMAL(10,2)');

  // Shift pass + gallery lock (2026-12-23), all additive. The view log has
  // no foreign keys so it outlives a design that is deleted for good.
  runPsql(`
    CREATE TABLE IF NOT EXISTS shop_devices (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      name VARCHAR(60) NOT NULL,
      key_hash VARCHAR(64) NOT NULL UNIQUE,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP,
      last_ip VARCHAR(64),
      last_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      removed_at TIMESTAMP
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS shop_network_addresses (
      id SERIAL PRIMARY KEY,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      address VARCHAR(64) NOT NULL,
      family INTEGER NOT NULL,
      first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      seen_from_device_id INTEGER REFERENCES shop_devices(id) ON DELETE SET NULL,
      UNIQUE(location_id, address)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS shift_passes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      attendance_id INTEGER,
      started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ends_at TIMESTAMP NOT NULL,
      ended_at TIMESTAMP,
      ended_reason VARCHAR(30),
      last_onsite_at TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_shift_passes_open ON shift_passes(user_id, device_id) WHERE ended_at IS NULL');
  runPsql(`
    CREATE TABLE IF NOT EXISTS gallery_view_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      design_id INTEGER,
      media_id INTEGER,
      action VARCHAR(20) NOT NULL,
      device_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_view_log_design ON gallery_view_log(design_id, created_at)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_gallery_view_log_user ON gallery_view_log(user_id, created_at)');
  ensureColumn('gallery_media', 'wm_video_path', 'TEXT');
  ensureColumn('gallery_media', 'wm_video_version', 'TEXT');
  {
    const shiftSettings = [
      ['shift_pass_required', '0', 'Counter staff, employees and florists can use the app only at the shop: 1 on, 0 off'],
      ['shift_wifi_check', '1', 'A shift pass on an own phone also needs the shop Wi-Fi: 1 on, 0 off'],
      ['gallery_roles', 'manager,counter_staff,employee', 'Staff roles that may open the photo gallery (the owner always can)'],
    ];
    for (const [k, v, d] of shiftSettings) {
      runPsql(`INSERT INTO settings (key, value, description) VALUES (${quoteLiteral(k)}, ${quoteLiteral(v)}, ${quoteLiteral(d)}) ON CONFLICT (key) DO NOTHING`);
    }
  }

  // Create additional indexes only when required tables/columns exist.
  ensurePerformanceIndexes();
}

function normalizeSql(sql) {
  let normalized = String(sql || '').trim();
  if (normalized.endsWith(';')) normalized = normalized.slice(0, -1);

  normalized = normalized
    .replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP')
    .replace(/date\('now'\)/gi, 'CURRENT_DATE');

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

function runPsql(sql) {
  const startedAt = performance.now();
  const proc = spawnSync('psql', [DATABASE_URL, '-X', '-q', '-t', '-A', '-c', sql], {
    encoding: 'utf8',
    env: { ...process.env, PGTZ: 'UTC' },
  });
  addDbTiming(performance.now() - startedAt);

  if (proc.status !== 0) {
    const stderr = (proc.stderr || '').trim();
    const stdout = (proc.stdout || '').trim();
    throw new Error(stderr || stdout || 'PostgreSQL query failed');
  }

  return (proc.stdout || '').trim();
}

function runSelect(sql) {
  const wrapped = `SELECT COALESCE(json_agg(mtx_row), '[]'::json)::text FROM (${sql}) mtx_row`;
  const output = runPsql(wrapped);

  if (!output) return [];

  const payload = output
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .join('\n') || '[]';
  try {
    return JSON.parse(payload);
  } catch {
    return [];
  }
}

function runMutation(sql, mode) {
  const output = runPsql(sql);
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (mode === 'insert') {
    const first = lines[0];
    const parsed = first != null && first !== '' && !Number.isNaN(Number(first))
      ? Number(first)
      : first || null;
    return {
      changes: lines.length,
      lastInsertRowid: parsed,
    };
  }

  return {
    changes: lines.length,
    lastInsertRowid: null,
  };
}

function toRunStatement(sql) {
  const normalized = normalizeSql(sql);
  const upper = normalized.toUpperCase();
  const isInsertIgnore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(normalized);

  let statement = normalized.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i, 'INSERT INTO ');

  if (isInsertIgnore) {
    statement += ' ON CONFLICT DO NOTHING';
  }

  if (upper.startsWith('INSERT')) {
    if (!/\bRETURNING\b/i.test(statement)) {
      statement += ' RETURNING id';
    }
    return { statement, mode: 'insert' };
  }

  if (upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
    if (!/\bRETURNING\b/i.test(statement)) {
      statement += ' RETURNING 1 as _affected';
    }
    return { statement, mode: 'mutate' };
  }

  return { statement, mode: 'other' };
}

function createPrepared(sql) {
  const rawSql = String(sql || '');

  return {
    get(...params) {
      const statement = bindParams(normalizeSql(rawSql), params);
      const rows = runSelect(statement);
      return rows[0] || undefined;
    },
    all(...params) {
      const statement = bindParams(normalizeSql(rawSql), params);
      return runSelect(statement);
    },
    run(...params) {
      const { statement: base, mode } = toRunStatement(rawSql);
      const statement = bindParams(base, params);

      if (mode === 'insert' || mode === 'mutate') {
        return runMutation(statement, mode);
      }

      runPsql(statement);
      return { changes: 0, lastInsertRowid: null };
    },
  };
}

// ─── Stock by variant (2026-12-30, docs/superpowers/specs/2026-12-30-stock-variants-design.md) ───
// Additive only. Every material gets one default variant called "Standard".
// Standard stores no count of its own: its count is material_stock minus the
// other variants' rows at that shop, so every older writer of material_stock
// (recipes, PO receive, adjust, transfers, undo) keeps working and lands on
// Standard. New variant code (utils/stock-variants.js) writes the variant row
// and material_stock together, so an item's stock is always the sum of its
// variants. Safe to run on every boot.
function ensureStockVariants() {
  runPsql(`
    CREATE TABLE IF NOT EXISTS material_variants (
      id SERIAL PRIMARY KEY,
      material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      label VARCHAR(80) NOT NULL,
      colour VARCHAR(60),
      design VARCHAR(60),
      quality VARCHAR(60),
      size VARCHAR(60),
      pack_label VARCHAR(30),
      pack_size DECIMAL(10,2) DEFAULT 1,
      low_at DECIMAL(10,2),
      selling_price DECIMAL(10,2),
      avg_cost DECIMAL(12,4),
      label_code VARCHAR(8),
      is_default INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_material_variants_material ON material_variants(material_id)');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_material_variants_one_default ON material_variants(material_id) WHERE is_default = 1');
  runPsql('CREATE UNIQUE INDEX IF NOT EXISTS idx_material_variants_label_code ON material_variants(label_code)');
  runPsql(`
    CREATE TABLE IF NOT EXISTS material_variant_stock (
      id SERIAL PRIMARY KEY,
      variant_id INTEGER NOT NULL REFERENCES material_variants(id) ON DELETE CASCADE,
      location_id INTEGER NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      quantity DECIMAL(10,2) NOT NULL DEFAULT 0,
      last_counted_at TIMESTAMP,
      last_counted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (variant_id, location_id)
    )
  `);
  runPsql(`
    CREATE TABLE IF NOT EXISTS purchase_receipts (
      id SERIAL PRIMARY KEY,
      purchase_order_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE CASCADE,
      quantity_pieces DECIMAL(10,2) NOT NULL,
      price_paid DECIMAL(12,4),
      quality VARCHAR(50),
      received_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  runPsql('CREATE INDEX IF NOT EXISTS idx_purchase_receipts_item ON purchase_receipts(purchase_order_item_id)');
  ensureColumn('material_transactions', 'variant_id', 'INTEGER REFERENCES material_variants(id) ON DELETE SET NULL');
  ensureColumn('material_transactions', 'qty_before', 'DECIMAL(10,2)');
  ensureColumn('material_transactions', 'qty_after', 'DECIMAL(10,2)');
  ensureColumn('material_transactions', 'price_paid', 'DECIMAL(12,4)');
  ensureColumn('material_transactions', 'reason', 'VARCHAR(120)');
  runPsql('CREATE INDEX IF NOT EXISTS idx_material_txn_variant ON material_transactions(variant_id)');
  ensureColumn('sale_items', 'material_variant_id', 'INTEGER REFERENCES material_variants(id) ON DELETE SET NULL');
  ensureColumn('sale_items', 'stock_taken', 'DECIMAL(10,2)');
  ensureColumn('purchase_order_items', 'variant_id', 'INTEGER REFERENCES material_variants(id) ON DELETE SET NULL');
  ensureColumn('materials', 'sold_as_is', 'INTEGER DEFAULT 0');
  // One Standard variant per material (new materials get theirs on the next
  // boot, or at once through utils/stock-variants.js defaultVariant)
  runPsql(`
    INSERT INTO material_variants (material_id, label, is_default, pack_size, created_by)
    SELECT m.id, 'Standard', 1,
      COALESCE(NULLIF(m.bundle_size_override, 0), CASE WHEN mc.has_bundle = 1 THEN NULLIF(mc.default_bundle_size, 0) END, 1),
      m.created_by
    FROM materials m LEFT JOIN material_categories mc ON mc.id = m.category_id
    WHERE NOT EXISTS (SELECT 1 FROM material_variants v WHERE v.material_id = m.id AND v.is_default = 1)
    ON CONFLICT DO NOTHING
  `);
  runPsql("INSERT INTO settings (key, value, description) VALUES ('stock_count_alert_pieces', '5', 'A count this many pieces off tells the owner') ON CONFLICT (key) DO NOTHING");
  runPsql("INSERT INTO settings (key, value, description) VALUES ('stock_count_alert_percent', '20', 'A count this many percent off tells the owner') ON CONFLICT (key) DO NOTHING");
}

function getDb() {
  if (!initialized) {
    runPsql('SELECT 1');
    ensureCriticalTimestampColumns();
    ensureCompatibilityColumns();
    ensureStockVariants();

    // ─── user_locations: backfill a missing unique constraint ─
    // Pre-existing bug (not introduced by any current sub-project): four
    // INSERT call sites (server/routes/users.js:251,358; locations.js:193,324)
    // have always assumed `(user_id, location_id)` is unique via
    // `ON CONFLICT (user_id, location_id) DO NOTHING`, but the live table
    // never actually had that constraint — every one of those inserts threw
    // "no unique or exclusion constraint matching the ON CONFLICT
    // specification". Verified zero duplicate (user_id, location_id) pairs
    // exist in the live data before adding this, so it's a safe, additive
    // backfill of what the code always assumed was already there.
    // Wrapped narrowly: runPsql throws on failure (e.g. a deploy target with
    // pre-existing duplicate (user_id, location_id) rows this dev DB never
    // had), and an uncaught throw here would leave `initialized` false
    // forever, taking down every subsequent sync-layer query on this
    // process. Everything else in this block keeps its normal (throwing)
    // error handling — this is the one statement that must degrade to a
    // loud warning instead of aborting startup.
    try {
      runPsql('CREATE UNIQUE INDEX IF NOT EXISTS user_locations_user_location_idx ON user_locations(user_id, location_id)');
    } catch (err) {
      console.warn(
        '⚠️  Could not create user_locations_user_location_idx — likely pre-existing duplicate ' +
        '(user_id, location_id) rows in this DB. The four INSERT ... ON CONFLICT (user_id, location_id) ' +
        'call sites (server/routes/users.js:251,358; locations.js:193,324) will keep throwing "no unique ' +
        'or exclusion constraint" errors until those duplicates are manually cleaned up and this index is ' +
        'created. Server startup is continuing without it.',
        err.message
      );
    }

    // ─── Seed preference settings (idempotent) ────────────────
    runPsql('CREATE UNIQUE INDEX IF NOT EXISTS settings_key_idx ON settings(key)');
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_walkin_auto_complete', '0', 'Auto-complete walk-in orders when all production tasks are marked done') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_pickup_auto_complete', '0', 'Auto-complete pickup orders when all production tasks are marked done') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_delivery_auto_complete', '0', 'Auto-complete delivery orders when all production tasks are marked done') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_new_v2_ui', '0', 'Enable the redesigned V2 Dashboard UI with unified order panels and inline task management') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_manager_override', '0', 'Manager Override: Assume only manager/owner are operating, auto-managing tasks and attendance') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_flexible_task_assignment', '1', 'Let any staff member start/complete a production task even if it is assigned to someone else') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_counter_marks_pickup', '0', 'Let counter staff mark a delivery picked up from the shop on behalf of the delivery partner') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('pref_counter_marks_delivered', '0', 'Let counter staff mark a delivery as delivered (and record COD collected) on behalf of the delivery partner') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('urgent_alert_sound', '1', 'Play a sound for urgent alerts (new orders, late or failed deliveries)') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('upi_qr_image_url', '', 'UPI QR code image shown to customers on the order-request page for self-service payment') ON CONFLICT (key) DO NOTHING`);
    runPsql(`INSERT INTO settings (key, value, description) VALUES ('quick_sale_tiles', '', 'Quick sale buttons chosen by the owner (JSON list). Empty means suggest top sellers') ON CONFLICT (key) DO NOTHING`);

    initialized = true;
    console.log('✅ Connected to PostgreSQL');
  }

  return {
    prepare(sql) {
      return createPrepared(sql);
    },
    exec(sql) {
      runPsql(normalizeSql(sql));
    },
    transaction(fn) {
      return (...args) => fn(...args);
    },
  };
}

function closeDb() {
  initialized = false;
}

module.exports = { getDb, closeDb, ensureStockVariants };
