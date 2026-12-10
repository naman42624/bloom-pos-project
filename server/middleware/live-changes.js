const { emitChange } = require('../utils/live');

// Which kinds of screen to refresh after a successful write under each mount.
const LIVE_ROUTE_KINDS = {
  '/api/sales': ['order', 'delivery', 'production'],
  '/api/quick-sale': ['order'],
  '/api/helper-cash': ['order'],
  '/api/customers': ['order'],
  '/api/order-requests': ['order_request', 'order'],
  '/api/order-request': ['order_request'],
  '/api/production': ['production', 'order'],
  '/api/deliveries': ['delivery', 'order'],
  '/api/delivery-routes': ['delivery'],
  '/api/recurring-orders': ['order'],
  '/api/bill-spares': ['order'],
  '/api/rider-km': ['delivery', 'order'],
  '/api/owner-book': ['order', 'delivery'],
};

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Sends one live:change after any successful write. A route can set
// res.locals.liveLocationId to name the location; else the body location_id
// is used; else every staff screen is told.
function liveChanges(kinds) {
  return (req, res, next) => {
    if (READ_METHODS.has(req.method)) return next();
    res.on('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      let locationId = res.locals && res.locals.liveLocationId;
      if (locationId === undefined || locationId === null || locationId === '') {
        const b = req.body && req.body.location_id;
        locationId = Number.isInteger(Number(b)) && Number(b) > 0 && b !== null && b !== '' ? Number(b) : null;
      }
      try { emitChange({ kinds, locationId }); } catch { /* never break a response */ }
    });
    next();
  };
}

module.exports = { liveChanges, LIVE_ROUTE_KINDS };
