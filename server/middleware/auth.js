const jwt = require('jsonwebtoken');
const { getDb } = require('../config/database');
const { getDb: getAsyncDb } = require('../config/database-async');
const { refuseIfExpired } = require('../utils/helper-access');
const { ACTIVE_USER_SQL, refuseInactive } = require('../utils/active-user');
const { isHelperRouteAllowed, HELPER_DENIED_MESSAGE } = require('../utils/helper-routes');
const { isOffShiftAllowed } = require('../utils/shift-routes');
const { isGated, gateCheck } = require('../utils/shift-gate');

// Sets req.shopDevice when the request carries an approved shop device key,
// and records the shop address it came from. A failure here is only logged:
// the request goes on as if there were no key.
async function attachShopDevice(req, rawKey) {
  try {
    // Required here: shop-device pulls in routes that require this file.
    const { identifyShopDevice, learnAddress } = require('../utils/shop-device');
    const db = await getAsyncDb();
    const device = await identifyShopDevice(db, rawKey);
    if (!device) return;
    req.shopDevice = device;
    await learnAddress(db, device, req.ip, req.user.id);
  } catch (err) {
    console.error('Shop device check failed:', err.message);
  }
}

// The shift pass gate (spec 4.5): runs after the shop device is known.
// Returns true when the request may go on; otherwise it has answered.
async function passShiftGate(req, res, fullPath) {
  if (!isGated(req.user) || isOffShiftAllowed(req.method, fullPath, req)) return true;
  let result;
  try {
    result = await gateCheck(await getAsyncDb(), req.user, req);
  } catch (err) {
    console.error('Shift pass check failed:', err.message);
    res.status(503).json({ success: false, message: "Couldn't check your shift. Try again in a moment." });
    return false;
  }
  if (!result.ok) {
    res.status(403).json({ success: false, code: result.code, message: result.message });
    return false;
  }
  req.shiftAccess = result;
  return true;
}

async function finishAuthentication(req, res, fullPath) {
  const shopKey = req.headers['x-shop-device'];
  if (shopKey) await attachShopDevice(req, shopKey);
  return passShiftGate(req, res, fullPath);
}

/**
 * Authentication middleware - verifies JWT token and attaches user to request
 */
function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Access denied. No token provided.',
      });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Fetch full user to ensure they still exist and are active
    const db = getDb();
    const user = db.prepare(ACTIVE_USER_SQL).get(decoded.id);

    const refusal = refuseInactive(user);
    if (refusal) {
      return res.status(refusal.status).json({ success: false, message: refusal.message });
    }

    const expiredMsg = refuseIfExpired(user);
    if (expiredMsg) {
      return res.status(401).json({ success: false, message: expiredMsg });
    }

    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    // Helpers are refused everywhere except their own short list of routes.
    if (user.role === 'helper' && !isHelperRouteAllowed(req.method, fullPath)) {
      return res.status(403).json({ success: false, message: HELPER_DENIED_MESSAGE });
    }

    req.user = user;
    if (!req.headers['x-shop-device'] && !isGated(user)) return next();
    finishAuthentication(req, res, fullPath).then((goOn) => { if (goOn) next(); }, next);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        message: 'Token has expired. Please login again.',
      });
    }
    return res.status(401).json({
      success: false,
      message: 'Invalid token.',
    });
  }
}

/**
 * Role-based authorization middleware.
 * Usage: authorize('owner', 'manager')
 * Ensures the authenticated user has one of the specified roles.
 */
function authorize(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to perform this action.',
      });
    }

    next();
  };
}

/**
 * Optional authentication — attaches user if token present, but doesn't block if absent.
 * Useful for endpoints accessible by both guests and logged-in users (e.g., scanning QR).
 * Warning: no shift pass gate runs here; never use it on a route that shows
 * sales, orders or photos to staff (use authenticate).
 */
function optionalAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const db = getDb();
    const user = db.prepare(ACTIVE_USER_SQL).get(decoded.id);

    const helperBlocked = user && user.role === 'helper'
      && !isHelperRouteAllowed(req.method, `${req.baseUrl || ''}${req.path || ''}`);
    if (user && user.is_active && !refuseIfExpired(user) && !helperBlocked) {
      req.user = user;
    }
    next();
  } catch {
    next();
  }
}

module.exports = { authenticate, authorize, optionalAuth };
