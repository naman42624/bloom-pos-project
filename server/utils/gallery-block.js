// Refuses every /uploads request that lands in the gallery folder (spec
// 2026-12-23 §4.7). Mounted on /uploads before express.static. The path is
// decoded and normalised the same way the static server would, and compared
// without letter case (a Mac disk ignores case), so no spelling of the
// gallery folder gets through.
const path = require('path');

function isGalleryPath(reqPath) {
  let p;
  try { p = decodeURIComponent(String(reqPath || '')); } catch (_e) { return true; }
  p = p.replace(/\\/g, '/');
  const norm = path.posix.normalize(`/${p}`).toLowerCase();
  return norm === '/gallery' || norm.startsWith('/gallery/');
}

function blockGalleryUploads(req, res, next) {
  if (!isGalleryPath(req.path)) return next();
  return res.status(404).json({ success: false, message: 'Not found' });
}

module.exports = { blockGalleryUploads, isGalleryPath };
