// Keeps only the newest of several overlapping reads, so an older reply can
// never overwrite a newer one. No React in here; a screen keeps one per fetch
// in a useRef.
export function makeLatest() {
  let last = 0;
  let userId = 0; // the user-started read still running, 0 if none
  let waiting = false; // a quiet reload was asked for while that read ran
  return {
    // Returns the read's number, or 0 when a quiet read must not start because
    // the user's own read is running (end() then asks for it afterwards).
    begin(quiet = false) {
      if (quiet && userId) { waiting = true; return 0; }
      last += 1;
      if (!quiet) { userId = last; waiting = false; }
      return last;
    },
    current(id) { return id === last; },
    // True when a quiet reload is owed now that this read is over.
    end(id) {
      if (id !== userId) return false;
      userId = 0;
      const owed = waiting;
      waiting = false;
      return owed;
    },
  };
}

// api.js errors carry a status; 0 (or none) means the server was not reached.
export function isServerOrNetworkError(e) {
  return !e || !e.status || e.status >= 500;
}
