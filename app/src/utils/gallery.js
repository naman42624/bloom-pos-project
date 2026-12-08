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
