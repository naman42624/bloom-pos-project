// Pure helpers for the design gallery (no React, no network).

// Same three lists as server/utils/gallery-access.js.
export const GALLERY_ROLES = {
  BROWSE: ['owner', 'manager', 'employee', 'counter_staff', 'florist_staff'],
  SELL: ['owner', 'manager', 'employee', 'counter_staff'],
  EDIT: ['owner', 'manager'],
};

export const canBrowseGallery = (role) => GALLERY_ROLES.BROWSE.includes(role);
export const canSellGallery = (role) => GALLERY_ROLES.SELL.includes(role);
export const canEditGallery = (role) => GALLERY_ROLES.EDIT.includes(role);

// /uploads/... path -> full URL. origin is passed by screens (api.getMediaUrl's
// origin); when left out it is read from the api service.
export function mediaUrl(rel, origin) {
  if (!rel) return null;
  if (/^https?:\/\//i.test(rel)) return rel;
  let base = origin;
  if (base === undefined) {
    try {
      // eslint-disable-next-line global-require
      base = require('../services/api').getApiOrigin();
    } catch (e) {
      base = '';
    }
  }
  const p = String(rel).startsWith('/') ? String(rel) : `/${rel}`;
  return `${base}${p}`;
}

export function askPriceUrl(whatsapp, code) {
  const digits = String(whatsapp || '').replace(/\D/g, '');
  const text = `Hi, what's the price for ${code}?`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

// Public link path -> token, or null. Tokens are 32 chars of base64url.
export function galleryTokenFromPath(path) {
  const m = /^\/+g\/([A-Za-z0-9_-]{32})\/?$/.exec(String(path || ''));
  return m ? m[1] : null;
}

export function uploadSummary({ added = 0, duplicate = 0, failed = 0 } = {}) {
  const parts = [];
  if (added > 0) parts.push(`✓ ${added} added`);
  if (duplicate > 0) parts.push(`⟲ ${duplicate} already in gallery (skipped)`);
  if (failed > 0) parts.push(`✗ ${failed} failed — Retry`);
  return parts.join(' · ');
}

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const has = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

export function formatPriceGuide({ min, max } = {}) {
  if (has(min) && has(max)) return `${rupees(min)} – ${rupees(max)}`;
  if (has(min)) return `From ${rupees(min)}`;
  if (has(max)) return `Up to ${rupees(max)}`;
  return '';
}

export function toggleSelection(set, id) {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// Columns for the grid from the window width.
export function gridColumns(width) {
  return width >= 800 ? 5 : 3;
}

export const GALLERY_SORTS = [
  { key: 'best', label: 'Best first' },
  { key: 'newest', label: 'Newest' },
  { key: 'shared', label: 'Most shared' },
  { key: 'ordered', label: 'Most ordered' },
];

export const TAG_GROUP_LABELS = { colour: 'Colour', flowers: 'Flowers', occasion: 'Occasion', size: 'Size', other: 'Other' };
export const TAG_GROUP_ORDER = ['colour', 'flowers', 'occasion', 'size', 'other'];

export const EMPTY_COPY = 'No designs yet. Tap Upload to add photos.';
// Florists cannot upload, so they are not told to tap a button they do not have.
export const emptyCopy = (canUpload) => (canUpload ? EMPTY_COPY : 'No designs yet.');

// Same cap as the server (a link holds at most 200 designs).
export const LINK_MAX = 200;
export const viewLinkHint = (total) => (Number(total) > LINK_MAX ? 'Too many to send. Filter down to 200 or fewer.' : '');

export const archivedUploadCopy = (code, canEdit = false) => (canEdit
  ? `${code} was archived. Tap Unarchive to bring it back.`
  : `${code} was archived. Ask a manager to bring it back.`);
export const archiveConfirm = (n) => ({
  title: `Archive ${n} ${n === 1 ? 'design' : 'designs'}?`,
  message: 'They stop showing in the gallery and in links. You can bring them back from the Archived filter.',
});

// Delete for good (owner only).
export function formatBytes(n) {
  if (n === null || n === undefined || typeof n !== 'number' || !Number.isFinite(n)) return '';
  const MB = 1024 * 1024;
  // Under 0.1 MB the MB figure would read 0.0 MB, so small sizes show in KB.
  if (n < 0.1 * MB) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < MB) return `${(n / MB).toFixed(1)} MB`;
  if (Math.round(n / MB) < 1024) return `${Math.round(n / MB)} MB`;
  return `${(n / (1024 * MB)).toFixed(1)} GB`;
}
export const deletePhotoConfirm = (code, isLast) => ({
  title: 'Delete this photo for good?',
  message: isLast
    ? `This is the last photo of ${code}, so ${code} is deleted too. It cannot be undone.`
    : 'It will be removed from the shop server. It cannot be undone.',
});
export const deleteForeverConfirm = (n, code) => ({
  title: n === 1 ? `Delete ${code} for good?` : `Delete ${n} designs for good?`,
  message: 'All photos and videos are removed from the shop server. Past orders keep the code. It cannot be undone.',
});
export const photoFreedCopy = (bytes) => (typeof bytes === 'number' && bytes > 0 ? `Photo deleted. Freed ${formatBytes(bytes)}.` : 'Photo deleted.');
export const freedCopy = (n, bytes) => {
  const freed = typeof bytes === 'number' && bytes > 0 ? ` Freed ${formatBytes(bytes)}.` : '';
  return `Deleted ${n} ${n === 1 ? 'design' : 'designs'}.${freed}`;
};

// Typed fields of the design Edit block, filled from the design.
const asText = (v) => (v === null || v === undefined ? '' : String(v));
export function designEditForm(design) {
  const p = (design && design.price) || {};
  return { title: asText(design && design.title), min: asText(p.min), max: asText(p.max), note: asText(p.note) };
}
// What PUT /gallery/designs/:id gets: only the fields that changed. A blank
// field clears it (null). Price fields are sent only when the design came with
// a price (roles that may see it); the server checks the numbers.
const cleanRupees = (v) => String(v || '').replace(/[₹,\s]/g, '');
export function designEditBody(form, design) {
  const before = designEditForm(design);
  const body = {};
  const title = String(form.title || '').trim();
  if (title !== before.title.trim()) body.title = title || null;
  if (design && design.price) {
    const min = cleanRupees(form.min);
    const max = cleanRupees(form.max);
    const note = String(form.note || '').trim();
    if (min !== cleanRupees(before.min)) body.price_min = min || null;
    if (max !== cleanRupees(before.max)) body.price_max = max || null;
    if (note !== before.note.trim()) body.price_note = note || null;
  }
  return body;
}
export const NO_MATCH_COPY = 'Nothing matches. Clear a filter or search for something else.';

// Set by the design screen when it changes something (keep, delete, archive), so the
// grid reloads once on return instead of on every return.
let galleryDirty = false;
export const markGalleryDirty = () => { galleryDirty = true; };
export function takeGalleryDirty() {
  const was = galleryDirty;
  galleryDirty = false;
  return was;
}

// ─── Signed picture links (spec 2026-12-23 §4.7) ─────────────
// Picture links end after about 10 minutes. When a picture fails to load on a
// screen that has been open a while, fetch the screen's data again for fresh
// links. Not again within minAgeMs of the last load, so a picture that is
// really broken cannot cause a reload loop.
export function createLinkRefresher({ refresh, minAgeMs = 60 * 1000, now = () => Date.now() }) {
  let loadedAt = now();
  let running = false;
  return {
    markLoaded() { loadedAt = now(); },
    onImageError() {
      if (running || now() - loadedAt < minAgeMs) return false;
      running = true;
      Promise.resolve()
        .then(refresh)
        .catch(() => {})
        .then(() => { running = false; loadedAt = now(); });
      return true;
    },
  };
}

export const VIDEO_NOT_AVAILABLE = 'Video not available';

// Share gave nothing back: the reason in plain words.
export function shareEmptyCopy({ videoUnavailable, many } = {}) {
  if (videoUnavailable) {
    return {
      title: 'Video not ready',
      message: many
        ? "These videos aren't ready to send yet. Try again in a few minutes, or send a photo."
        : "This video isn't ready to send yet. Try again in a few minutes, or send a photo.",
    };
  }
  return { title: 'Nothing to share', message: many ? 'These designs have no photo yet.' : 'This design has no photo yet.' };
}

// ─── View log (owner) ────────────────────────────────────────
const VIEW_ACTION_LABELS = {
  open: 'Opened',
  share: 'Shared',
  show_customer: 'Showed a customer',
  original: 'Downloaded the original',
  screenshot: 'Took a screenshot',
  link: 'Made a customer link',
};
export function viewActionLabel(action) {
  return VIEW_ACTION_LABELS[action] || String(action || '');
}

// The gallery refused because this person is not clocked in (server code
// GALLERY_CLOCK_IN): the screen offers a Clock in button.
export function needsClockIn(err) {
  return !!err && err.code === 'GALLERY_CLOCK_IN';
}
export const CLOCK_IN_NO_SHOP = 'Pick your shop on the home screen first, then tap Clock in.';
export const CLOCK_IN_FAILED = "We couldn't clock you in. Check the connection and tap Clock in again.";

// ─── Who can see the gallery (owner setting gallery_roles) ───
export const GALLERY_ROLE_CHOICES = [
  { role: 'manager', label: 'Managers' },
  { role: 'counter_staff', label: 'Counter staff' },
  { role: 'employee', label: 'Employees' },
  { role: 'florist_staff', label: 'Florists' },
];
export const DEFAULT_GALLERY_ROLES = 'manager,counter_staff,employee';

// The setting's value -> list of ticked roles. Not set yet = the default.
export function parseGalleryRoles(value) {
  const raw = value === undefined || value === null ? DEFAULT_GALLERY_ROLES : String(value);
  const picked = raw.split(',').map((r) => r.trim()).filter(Boolean);
  return GALLERY_ROLE_CHOICES.map((c) => c.role).filter((r) => picked.includes(r));
}

// Tick or untick one role; the answer is the value to save.
export function toggleGalleryRole(value, role) {
  const list = parseGalleryRoles(value);
  const next = list.includes(role) ? list.filter((r) => r !== role) : [...list, role];
  return GALLERY_ROLE_CHOICES.map((c) => c.role).filter((r) => next.includes(r)).join(',');
}
