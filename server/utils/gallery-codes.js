// Design codes for the photo gallery. Codes are PREFIX-N, N counts up per type
// and is never reused (a rolled back transaction gives the number back too).

// Must run inside withTransaction: pass the tx object.
async function allocateCode(tx, typeId) {
  const row = await tx.prepare(
    'UPDATE gallery_types SET next_number = next_number + 1 WHERE id = ? RETURNING code_prefix, next_number - 1 AS n'
  ).get(typeId);
  if (!row) throw new Error('Unknown gallery type');
  return `${row.code_prefix}-${row.n}`;
}

module.exports = { allocateCode };
