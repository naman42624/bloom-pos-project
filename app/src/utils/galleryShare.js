// Sharing gallery designs. Pure: everything the platform does is passed in, so node can test it.
//   items:   [{ code, kind, url, filename, mime }]  (url is already a full URL)
//   web:     fetchFile(item) -> File/Blob, nav = navigator, download(file, item)
//   native:  share(item, index, total) shares one item (the screen downloads it and opens the sheet)
// Resolves { shared, downloaded, cancelled }. Cancelling the share sheet is not an error.

const isCancel = (e) => !!e && (e.name === 'AbortError' || e.code === 'ERR_SHARING_CANCELLED');

export const SHARE_FALLBACK_COPY = "Couldn't open sharing, so the photos were saved instead.";

// Web step 1: fetch every file. Done on the first tap, before any share sheet is asked for.
export async function prepareShare(items, { fetchFile }) {
  const files = [];
  for (const it of items) files.push(await fetchFile(it));
  return files;
}

// Web step 2: must run straight from a tap. navigator.share is called synchronously (no await
// before it), using the files already fetched. Any failure other than a cancel saves the files.
export function sendPrepared(files, items, { nav, download }) {
  const out = { shared: 0, downloaded: 0, cancelled: false, fellBack: false };
  const saveAll = () => {
    files.forEach((f, i) => { download(f, items[i]); out.downloaded += 1; });
    return out;
  };
  if (!(nav && typeof nav.share === 'function' && typeof nav.canShare === 'function' && nav.canShare({ files }))) {
    return Promise.resolve(saveAll());
  }
  return nav.share({ files }).then(() => {
    out.shared = files.length;
    return out;
  }, (e) => {
    if (isCancel(e)) { out.cancelled = true; return out; }
    out.fellBack = true;
    return saveAll();
  });
}

export async function shareDesigns(items, opts = {}) {
  const { platform, nav, fetchFile, download, share, onProgress } = opts;
  const out = { shared: 0, downloaded: 0, cancelled: false };
  if (!items || items.length === 0) return out;

  if (platform === 'web') {
    const files = await prepareShare(items, { fetchFile });
    return sendPrepared(files, items, { nav, download });
  }

  // Native: there is no multi-file share, so one design at a time.
  for (let i = 0; i < items.length; i += 1) {
    if (onProgress) onProgress(i + 1, items.length);
    try {
      await share(items[i], i, items.length);
      out.shared += 1;
    } catch (e) {
      if (isCancel(e)) { out.cancelled = true; break; }
      throw e;
    }
  }
  return out;
}

// Real-platform helpers used by the screens (not unit-tested; they touch the device).
export async function fetchAsFile(item) {
  const res = await fetch(item.url);
  if (!res.ok) throw new Error("Couldn't get the photo to share. Check the connection and try again.");
  const blob = await res.blob();
  return new File([blob], item.filename, { type: item.mime || blob.type });
}

export function downloadFile(file) {
  const href = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = href;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}

export async function shareOneNative(item) {
  // eslint-disable-next-line global-require
  const FileSystem = require('expo-file-system');
  // eslint-disable-next-line global-require
  const Sharing = require('expo-sharing');
  const dest = `${FileSystem.cacheDirectory}${item.filename}`;
  const got = await FileSystem.downloadAsync(item.url, dest);
  if (got.status && got.status >= 400) throw new Error("Couldn't get the photo to share. Check the connection and try again.");
  await Sharing.shareAsync(got.uri, { mimeType: item.mime, dialogTitle: item.code });
}

const withOrigin = (list, origin) => (list || []).map((d) => ({ ...d, url: /^https?:/i.test(d.url) ? d.url : `${origin}${d.url}` }));

// Web first tap: ask the server for stamped copies and fetch them. Returns { items, files }.
export async function prepareWebByIds(api, ids, origin) {
  const res = await api.galleryShare(ids);
  const items = withOrigin(res.data, origin);
  const files = items.length ? await prepareShare(items, { fetchFile: fetchAsFile }) : [];
  return { items, files };
}

// Native: share one design at a time.
export async function shareNativeByIds(api, ids, origin, onProgress) {
  const res = await api.galleryShare(ids);
  const items = withOrigin(res.data, origin);
  if (items.length === 0) return { shared: 0, downloaded: 0, cancelled: false, empty: true };
  return shareDesigns(items, { platform: 'native', share: shareOneNative, onProgress });
}

// Show customer: only { code, kind, url, poster } ever leaves this function, never the detail
// object, so no price or note can reach the customer screen. Photos use the display image from
// the grid row; a video needs its file address, which only the design detail has.
export async function buildShowItems(api, rows) {
  const out = [];
  for (const d of rows) {
    const c = d.cover;
    if (c && c.kind === 'video') {
      let video = null;
      try {
        const res = await api.galleryDesign(d.id);
        const media = (res.data && res.data.media) || [];
        video = media.find((m) => m.kind === 'video' && m.video_url) || null;
      } catch (e) { /* fall back to the poster below */ }
      if (video) {
        out.push({ code: d.code, kind: 'video', url: video.video_url, poster: video.poster_url || video.display_url || c.display_url || null });
        continue;
      }
    }
    const pic = c && (c.display_url || c.thumb_url);
    if (pic) out.push({ code: d.code, kind: 'photo', url: pic, poster: null });
  }
  return out;
}
