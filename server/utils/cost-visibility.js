// What we paid is owner data (CLAUDE.md role model; flow analysis UX-007).
// The owner always sees cost; a manager only when the owner turns on the
// `manager_sees_cost` setting ('1'); nobody else ever does.
//
// hideCost() is mounted in front of the products, materials and stock
// routers. It wraps res.json and deletes every cost key from the response,
// however deep, for anyone who may not see cost. Selling prices are not
// cost and stay (a material's selling_price is what staff charge for it).

const { getDb: getAsyncDb } = require('../config/database-async');

const COST_KEYS = new Set([
  'estimated_cost',
  'cost_per_unit',
  'supplier_avg_cost',
  'avg_cost',
  'avg_purchase_cost',
  'unit_cost',
  'default_price_per_unit',
  'actual_price_per_unit',
  'expected_price_per_unit',
  'stock_value',
  'total_stock_value',
  'total_value',
  'price_paid', // stock arrivals and PO receipts (stock by variant)
]);

async function managerSeesCost(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'manager_sees_cost'").get();
  return !!row && String(row.value).trim() === '1';
}

async function canSeeCost(user, db) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  if (user.role === 'manager') return managerSeesCost(db || await getAsyncDb());
  return false;
}

// Mutates and returns v.
function stripCost(v, seen = new WeakSet()) {
  if (!v || typeof v !== 'object' || seen.has(v)) return v;
  seen.add(v);
  if (Array.isArray(v)) { for (const x of v) stripCost(x, seen); return v; }
  for (const k of Object.keys(v)) {
    if (COST_KEYS.has(k)) delete v[k];
    else stripCost(v[k], seen);
  }
  return v;
}

// Express middleware, mounted before the router: req.user is set later by
// the route's own authenticate, so the decision is made when the response
// is sent, not on the way in.
function hideCost() {
  return (req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      canSeeCost(req.user)
        .then((ok) => json(ok ? body : stripCost(body)))
        .catch(() => json(stripCost(body)));
      return res;
    };
    next();
  };
}

// Route middleware for writes that take a recipe cost: someone who cannot
// see cost cannot set it either. Their cost_per_unit is dropped, so a new
// line stores 0 (the estimate then falls back to supplier prices) and an
// edited line keeps what it had, instead of a hidden value coming back as 0.
function dropCostInput() {
  return async (req, res, next) => {
    try {
      if (await canSeeCost(req.user)) return next();
      if (req.body && typeof req.body === 'object') {
        delete req.body.cost_per_unit;
        if (Array.isArray(req.body.materials)) for (const m of req.body.materials) if (m && typeof m === 'object') delete m.cost_per_unit;
      }
      next();
    } catch (err) { next(err); }
  };
}

module.exports = { COST_KEYS, canSeeCost, managerSeesCost, stripCost, hideCost, dropCostInput };
