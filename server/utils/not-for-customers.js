// Staff-only reads that used to check only for a login (flow analysis
// UX-001, UX-007): a customer account gets 403 here.
function notForCustomers(req, res, next) {
  if (req.user && req.user.role === 'customer') return res.status(403).json({ success: false, message: 'Access denied' });
  next();
}

module.exports = { notForCustomers };
