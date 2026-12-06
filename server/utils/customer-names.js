const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'smt']);

function cleanName(s) {
  const words = String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\./g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !HONORIFICS.has(w) && w !== 'ji');
  return words.join(' ');
}

function sameName(a, b) {
  const x = cleanName(a);
  const y = cleanName(b);
  if (!x || !y) return true;
  if (x === y) return true;
  return (x + ' ').startsWith(y + ' ') || (y + ' ').startsWith(x + ' ');
}

module.exports = { cleanName, sameName };
