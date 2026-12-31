// Offline audio, stored on the phone in IndexedDB.
import * as db from './db.js';
import { fetchBlob } from './drive.js';
import { candidates, audioAddress } from './net.js';
import { trackFor } from './podcasts.js';

const listeners = new Set();
export const onChange = fn => listeners.add(fn);
// detail: { id, progress } while downloading; { id } when a download starts, ends or is removed.
const notify = (detail = {}) => listeners.forEach(fn => fn(detail));

const inFlight = new Map();   // id -> progress 0..1

export const progress = id => inFlight.get(id);

export async function isSaved(id) {
  return Boolean(await db.get('blobs', id));
}

export async function save(track) {
  if (inFlight.has(track.id)) return;
  inFlight.set(track.id, 0);
  notify({ id: track.id });
  try {
    let blob;
    if (track.source === 'drive') {
      blob = await fetchBlob(track.driveId);
    } else {
      // The feed proxy carries text only, so audio must come straight from the show's host.
      // Last try: the address the link redirects to (the relay looks it up; the audio doesn't pass through it).
      let res;
      const tries = candidates(track.audioUrl);
      for (let i = 0; i < tries.length; i++) {
        const url = tries[i];
        try {
          res = await fetch(url);
          if (res.ok) break;
        } catch { /* blocked: try the next address */ }
        res = null;
        if (i === tries.length - 1 && !tries.extra) {
          tries.extra = true;
          const final = await audioAddress(track.audioUrl);
          if (final) tries.push(final);
        }
      }
      if (!res) throw new Error("this show doesn't allow downloads (it still streams)");
      blob = await readWithProgress(res, track);
    }
    await db.put('blobs', {
      id: track.id,
      blob,
      saved: Date.now(),
      size: blob.size,
      track: { ...track, notes: undefined },
    });
    if (navigator.storage?.persist) navigator.storage.persist();
  } finally {
    inFlight.delete(track.id);
    notify({ id: track.id });
  }
}

async function readWithProgress(res, track) {
  const total = Number(res.headers.get('content-length')) || track.size || 0;
  if (!res.body || !total) return res.blob();
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    inFlight.set(track.id, Math.min(got / total, 1));
    notify({ id: track.id, progress: inFlight.get(track.id) });
  }
  return new Blob(chunks, { type: track.type || res.headers.get('content-type') || 'audio/mpeg' });
}

export async function remove(id) {
  await db.del('blobs', id);
  notify({ id });
}

export async function list() {
  return (await db.getAll('blobs')).map(b => ({ ...b.track, size: b.size, saved: b.saved }));
}

export async function blobFor(id) {
  return (await db.get('blobs', id))?.blob || null;
}

// ---- Keep the newest N episodes of every show downloaded (per-device setting, 0 = off) ----
export const DEFAULT_KEEP = 2;
const RETRY_AFTER = 12 * 3600 * 1000;   // shows that block downloads: don't retry constantly

let managing = false;
let rerun = false;

// `protect`: ids that must not be deleted (playing now, Up Next).
export async function autoManage(protect = []) {
  if (managing) { rerun = true; return; }
  managing = true;
  try {
    const keepN = await db.kv.get('autoDownload', DEFAULT_KEEP);
    if (!keepN) return;
    const keep = new Set(protect);
    const wanted = [];
    for (const show of await db.getAll('podcasts')) {
      const newest = (await db.byIndex('episodes', 'feedUrl', show.feedUrl))
        .sort((a, b) => b.pubDate - a.pubDate).slice(0, keepN);
      for (const ep of newest) {
        keep.add(ep.id);
        if (!ep.played) wanted.push(trackFor(ep, show));
      }
    }
    // Remove podcast downloads that aren't among the newest N (Drive music is never touched).
    for (const b of await db.getAll('blobs')) {
      if (b.track?.source !== 'drive' && !keep.has(b.id)) await remove(b.id);
    }
    const failed = await db.kv.get('autoDownloadFailed', {});
    const saved = new Set(await db.blobKeys());
    for (const track of wanted) {
      if (saved.has(track.id) || inFlight.has(track.id)) continue;
      if (failed[track.id] && Date.now() - failed[track.id] < RETRY_AFTER) continue;
      try {
        await save(track);
        delete failed[track.id];
      } catch {
        failed[track.id] = Date.now();
      }
      await db.kv.set('autoDownloadFailed', failed);
    }
  } finally {
    managing = false;
    if (rerun) { rerun = false; setTimeout(() => autoManage(protect), 1000); }
  }
}
