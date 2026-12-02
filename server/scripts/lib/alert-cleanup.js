/**
 * Suites that make orders now also make urgent alerts, for every owner.
 * Requiring this file removes them when the script exits.
 *
 * A suite that knows its own sale ids hands the array over:
 *   require('./lib/alert-cleanup').trackSales(createdSaleIds);
 * and only the alerts of those sales (and of their deliveries) are removed,
 * so two suites running at once never delete each other's alerts.
 *
 * Only rows made since the script started, for orders newer than the start,
 * are ever removed: those whose order is already gone, plus the suite's own.
 * A suite that tracks nothing also loses the alerts of Test Loc orders, which
 * can touch a suite running at the same time.
 */
const { spawnSync } = require('child_process');
require('dotenv').config();

const url = process.env.DATABASE_URL || '';
const local = /@?(localhost|127\.0\.0\.1)[:/]/.test(url);
const psql = (sql) => spawnSync('psql', [url, '-X', '-q', '-t', '-A', '-c', sql], { encoding: 'utf8' });
const maxOf = (table) => Number(psql(`SELECT COALESCE(MAX(id), 0) FROM ${table}`).stdout.trim());
const tracked = [];

function trackSales(ids) {
  if (Array.isArray(ids)) tracked.push(ids);
}

if (local) {
  const start = maxOf('notifications');
  const first = { sales: maxOf('sales'), deliveries: maxOf('deliveries'), requests: maxOf('order_requests') };
  if (Number.isInteger(start) && start > 0) {
    process.on('exit', () => {
      const own = [...new Set(tracked.flat().map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
      const list = own.length > 0 ? own.join(',') : '0';
      // An alert of something that is gone is always safe to remove. One whose
      // order still exists goes only if it is this suite's (tracked ids), or,
      // when the suite tracks nothing, if it is at Test Loc.
      const mineSale = (col) => (own.length > 0 ? `${col} IN (${list})` : `${col} IN (SELECT id FROM sales WHERE location_id = 4)`);
      const sql = `DELETE FROM notifications n WHERE n.id > ${start} AND (
        (n.alert_key ~ '^new_order:[0-9]+$' AND split_part(n.alert_key, ':', 2)::numeric > ${first.sales}
          AND (NOT EXISTS (SELECT 1 FROM sales s WHERE s.id::text = split_part(n.alert_key, ':', 2))
            OR split_part(n.alert_key, ':', 2)::numeric IN (SELECT id FROM sales WHERE ${mineSale('id')})))
        OR (n.alert_key ~ '^(late|failed|assigned):[0-9]+' AND split_part(n.alert_key, ':', 2)::numeric > ${first.deliveries}
          AND (NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id::text = split_part(n.alert_key, ':', 2))
            OR split_part(n.alert_key, ':', 2)::numeric IN (SELECT id FROM deliveries WHERE ${mineSale('sale_id')})))
        OR (n.alert_key ~ '^order_request:[0-9]+$' AND split_part(n.alert_key, ':', 2)::numeric > ${first.requests}
          AND (NOT EXISTS (SELECT 1 FROM order_requests o WHERE o.id::text = split_part(n.alert_key, ':', 2))
            OR split_part(n.alert_key, ':', 2)::numeric IN (SELECT id FROM order_requests WHERE ${mineSale('created_sale_id')}))))`;
      const r = psql(sql);
      if (r.status !== 0) console.error(`   (alert cleanup warning: ${r.stderr})`);
    });
  }
}

module.exports = { trackSales };
