// Shared by the HTTP sign-in check (middleware/auth.js) and the live socket
// sign-in (utils/live.js), so both always say the same thing.
const ACTIVE_USER_SQL = 'SELECT id, phone, email, name, role, is_active, access_until FROM users WHERE id = ?';

// Returns { status, message } when the account cannot be used, otherwise null.
function refuseInactive(user) {
  if (!user) return { status: 401, message: 'User no longer exists.' };
  if (!user.is_active) return { status: 403, message: 'Account has been deactivated. Contact your manager.' };
  return null;
}

module.exports = { ACTIVE_USER_SQL, refuseInactive };
