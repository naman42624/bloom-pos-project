// Runs uploads a few at a time. Pure: no React, no api import. The screen passes uploadOne.
// Each result: { file, status: 'added'|'duplicate'|'archived'|'failed', message?, design? }.
// uploadOne returns a status string, or { status, design } (design = { id, code }).

const tally = (results) => ({
  added: results.filter((r) => r.status === 'added').length,
  duplicate: results.filter((r) => r.status === 'duplicate').length,
  archived: results.filter((r) => r.status === 'archived').length,
  failed: results.filter((r) => r.status === 'failed').length,
  results,
});

async function runSome(files, indexes, results, uploadOne, concurrency, onChange) {
  const emit = (i, status, message, design) => { if (onChange) onChange(i, status, message, design); };
  indexes.forEach((i) => emit(i, 'waiting'));
  let next = 0;
  const worker = async () => {
    while (next < indexes.length) {
      const i = indexes[next++];
      emit(i, 'uploading');
      try {
        const out = await uploadOne(files[i]);
        const st = typeof out === 'string' ? out : out && out.status;
        const status = st === 'duplicate' || st === 'archived' ? st : 'added';
        const design = out && typeof out === 'object' && out.design ? out.design : undefined;
        results[i] = design ? { file: files[i], status, design } : { file: files[i], status };
        emit(i, status, undefined, design);
      } catch (e) {
        const message = (e && e.message) || 'This file could not be uploaded. Tap Retry.';
        results[i] = { file: files[i], status: 'failed', message };
        emit(i, 'failed', message);
      }
    }
  };
  const n = Math.max(1, Math.min(concurrency, indexes.length));
  await Promise.all(Array.from({ length: n }, worker));
}

export async function runUploadQueue(files, uploadOne, { concurrency = 3, onChange } = {}) {
  const results = files.map((file) => ({ file, status: 'waiting' }));
  await runSome(files, files.map((_, i) => i), results, uploadOne, concurrency, onChange);
  return tally(results);
}

// Re-runs only the failed files; the others keep their result.
export async function retryFailed(prevResults, uploadOne, { concurrency = 3, onChange } = {}) {
  const files = prevResults.map((r) => r.file);
  const results = prevResults.map((r) => ({ ...r }));
  const indexes = results.map((r, i) => (r.status === 'failed' ? i : -1)).filter((i) => i >= 0);
  await runSome(files, indexes, results, uploadOne, concurrency, onChange);
  return tally(results);
}

// The leave prompt shows only while uploading, and not again once the person chose Leave.
export const shouldBlockLeave = ({ running, leaving }) => !!running && !leaving;
