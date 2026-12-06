// Phone match key: digits only; a number carrying a 91 or 0 prefix and more
// than 10 digits is cut to its last 10. Pure, no DB.
function phoneKey(raw) {
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length > 10 && (d.startsWith('91') || d.startsWith('0'))) return d.slice(-10);
  return d;
}

// "98.. / 97.." -> first number as the key, the rest kept raw.
function splitPhones(raw) {
  const parts = String(raw == null ? '' : raw)
    .split(/[\/,;&\n]+|\s+or\s+/i)
    .map((s) => s.trim())
    .filter((s) => /\d/.test(s))
    // Two numbers typed with only a space between them: a part with 20+ digits is cut at its spaces.
    .flatMap((s) => (s.replace(/\D/g, '').length >= 20 ? s.split(/\s+/).filter((t) => /\d/.test(t)) : [s]));
  if (!parts.length) return { key: '', extra: [] };
  return { key: phoneKey(parts[0]), extra: parts.slice(1) };
}

// SQL expression equal to phoneKey(col). Same shape as idx_users_phone_key in
// database.js, so a query on it can use that index.
function PHONE_KEY_SQL(col) {
  const d = `regexp_replace(${col}, '\\D', '', 'g')`;
  return `(CASE WHEN length(${d}) > 10 AND (${d} LIKE '91%' OR ${d} LIKE '0%') THEN right(${d}, 10) ELSE ${d} END)`;
}

module.exports = { phoneKey, splitPhones, PHONE_KEY_SQL };
