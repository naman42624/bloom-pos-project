// Mirrors server/utils/customer-names.js (cleanName / sameName).
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'smt']);

export function cleanName(s) {
  const words = String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\./g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !HONORIFICS.has(w) && w !== 'ji');
  // Join runs of single-letter initials: "r k sharma" -> "rk sharma".
  const out = [];
  for (const w of words) {
    if (w.length === 1 && out.length && out[out.length - 1].init) out[out.length - 1].w += w;
    else out.push({ w, init: w.length === 1 });
  }
  return out.map((o) => o.w).join(' ');
}

export function sameName(a, b) {
  const x = cleanName(a);
  const y = cleanName(b);
  if (!x || !y) return true;
  if (x === y) return true;
  return (x + ' ').startsWith(y + ' ') || (y + ' ').startsWith(x + ' ');
}

// "Saved as Priya Kapoor" when the number belongs to a saved customer whose name differs from what was typed.
export function savedAsText(savedName, typedName) {
  const saved = String(savedName == null ? '' : savedName).trim();
  if (!saved || sameName(saved, typedName)) return null;
  return `Saved as ${saved}`;
}
