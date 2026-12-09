// Links an order line to a gallery design. Never throws and never blocks a sale:
// anything unknown, archived or malformed answers null.
const { resolveDesign } = require('./gallery-query');

// Returns the kept design id (a merged-away id follows its merge) or null.
async function resolveGalleryDesignId(db, rawId) {
  let raw = rawId;
  if (typeof raw === 'string' && /^\d{1,9}$/.test(raw.trim())) raw = Number(raw.trim());
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 999999999) return null;
  try {
    const hit = await resolveDesign(db, String(raw));
    return hit ? hit.design.id : null;
  } catch (_e) {
    return null;
  }
}

module.exports = { resolveGalleryDesignId };
