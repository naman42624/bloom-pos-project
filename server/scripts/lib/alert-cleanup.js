/**
 * Suites that make orders now also make urgent alerts, for every owner.
 * Requiring this file removes them when the script exits: only rows newer than
 * the start of the script, with an alert_key, whose sale, delivery or request
 * is gone or (sale, delivery) belongs to Test Loc.
 */
const { spawnSync } = require('child_process');
require('dotenv').config();

const url = process.env.DATABASE_URL || '';
const local = /@?(localhost|127\.0\.0\.1)[:/]/.test(url);
const psql = (sql) => spawnSync('psql', [url, '-X', '-q', '-t', '-A', '-c', sql], { encoding: 'utf8' });

if (local) {
  const start = Number(psql('SELECT COALESCE(MAX(id), 0) FROM notifications').stdout.trim());
  if (Number.isInteger(start) && start > 0) {
    process.on('exit', () => {
      const r = psql(`DELETE FROM notifications n WHERE n.id > ${start} AND (
        (n.alert_key LIKE 'new_order:%' AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.id::text = split_part(n.alert_key, ':', 2) AND s.location_id <> 4))
        OR (n.alert_key ~ '^(late|failed|assigned):' AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id::text = split_part(n.alert_key, ':', 2) AND d.location_id <> 4))
        OR (n.alert_key LIKE 'order_request:%' AND NOT EXISTS (SELECT 1 FROM order_requests o WHERE o.id::text = split_part(n.alert_key, ':', 2))))`);
      if (r.status !== 0) console.error(`   (alert cleanup warning: ${r.stderr})`);
    });
  }
}
