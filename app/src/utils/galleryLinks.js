// Small helpers for gallery links (no React). Copy touches the device, the rest is pure.
export const EXPIRY_CHOICES = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 0, label: 'Never' },
];

export const whatsappLinkUrl = (url) => `https://wa.me/?text=${encodeURIComponent(url)}`;

export function titleFromView(typeName, tagNames, total) {
  const parts = [typeName, ...(tagNames || [])].filter(Boolean);
  const t = parts.join(' ').trim();
  return t ? t.slice(0, 80) : `${total || 0} designs`;
}

export function endsLabel(link, now = new Date()) {
  if (link.disabled_at) return 'Switched off';
  if (!link.expires_at) return 'Never ends';
  const d = new Date(link.expires_at);
  if (Number.isNaN(d.getTime())) return 'Never ends';
  if (d.getTime() <= now.getTime()) return 'Ended';
  return `Ends ${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`;
}

export const linkIsActive = (link, now = new Date()) => endsLabel(link, now).startsWith('Ends') || endsLabel(link, now) === 'Never ends';

export async function copyText(text) {
  try {
    // eslint-disable-next-line global-require
    const Clipboard = require('expo-clipboard');
    await Clipboard.setStringAsync(text);
    return true;
  } catch (e) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) { await navigator.clipboard.writeText(text); return true; }
    } catch (e2) { /* fall through */ }
    return false;
  }
}
