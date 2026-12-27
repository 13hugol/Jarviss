// Moments memory: things to remember, each with a title, a description, the user's note, tags, a time and the media
// that was saved with it (usually a screenshot; a camera photo and/or a short video too when the assistant chose
// them): like the phone's "moments" gallery, searchable by words, tags and dates. The index is
// ~/Jarvis/Data/moments.json and the media lives in ~/Jarvis/Moments/<id>.<ext>. The assistant saves and recalls
// them with the moment tools (tools.mjs), the panel's Memory page shows them and moments-cli.mjs reads them from a
// terminal.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dataPaths } from './datadir.mjs';
import { redactKeys } from './diagnostics.mjs';
import { jarvisRoot, writeJson } from './store.mjs';

export const MOMENTS_DIR = path.join(jarvisRoot(), 'Moments');
export const MOMENTS_FILE = path.join(dataPaths().dir, 'moments.json');
export const MAX_MOMENTS = 400, MAX_TITLE = 120, MAX_DESC = 1200, MAX_NOTE = 2000, MAX_TAGS = 16, MAX_IMAGE_BYTES = 6 * 1024 * 1024, MAX_VIDEO_BYTES = 25 * 1024 * 1024;

// Allowed media types and their file extensions. A missing or unknown image type falls back to JPEG, a video to WebM.
const IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const VIDEO_EXT = { 'video/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const cleanType = (t) => String(t ?? '').split(';')[0].trim().toLowerCase();

const oneLine = (s, n) => redactKeys(String(s ?? '').replace(/\s+/g, ' ').trim()).slice(0, n);
// Notes and descriptions may keep line breaks (people write lists); everything else is one line.
const lines = (s, n) => redactKeys(String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()).slice(0, n);
const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : tags ? [tags] : []).map((t) => oneLine(t, 40).toLowerCase().replace(/^#/, '').replace(/\s+/g, '-')).filter(Boolean))].slice(0, MAX_TAGS);
const copyMedia = (x) => (x ? { ...x } : null);
const copy = (m) => ({ ...m, tags: [...(m.tags ?? [])], image: copyMedia(m.image), video: copyMedia(m.video) });

const STOP = new Set('the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than as by we they them he she his her our us'.split(' '));
const tokens = (text) => [...new Set(String(text ?? '').toLowerCase().match(/[a-z0-9]{2,}/g)?.filter((w) => !STOP.has(w)) ?? [])];
const doc = (m) => [m.title, m.description, m.note, ...(m.tags ?? [])].join(' ');

function load() {
  try {
    const m = JSON.parse(readFileSync(MOMENTS_FILE, 'utf8'));
    return m?.version === 1 && Array.isArray(m.moments) ? m : { version: 1, moments: [] };
  } catch { return { version: 1, moments: [] }; }
}
const save = (M) => writeJson(MOMENTS_FILE, M, { backup: true });
// One change at a time in this process, so two saves can't overwrite each other's read.
let queue = Promise.resolve();
const locked = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

function newId(M) {
  const taken = new Set(M.moments.map((m) => m.id));
  for (;;) { const id = `mo${randomBytes(3).toString('hex')}`; if (!taken.has(id)) return id; }
}

const mediaPathOf = (m, kind) => (m?.[kind]?.file ? path.join(MOMENTS_DIR, path.basename(m[kind].file)) : null);
// Removes every media file a moment owns (its image and its video).
async function dropMedia(m) {
  for (const kind of ['image', 'video']) {
    const file = mediaPathOf(m, kind);
    if (file) await fs.rm(file, { force: true }).catch(() => {});
  }
}
// Writes one media file (image or video) beside the index, private to the user; null when none was given.
async function writeMedia(id, kind, spec) {
  if (!spec?.data?.length) return null;
  const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data);
  const max = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (data.length > max) throw new Error(kind === 'video' ? 'That video is too big to keep (over 25 MB).' : 'That screenshot is too big to keep (over 6 MB).');
  const ext = kind === 'video' ? VIDEO_EXT : IMAGE_EXT;
  let mediaType = cleanType(spec.mediaType);
  if (!ext[mediaType]) mediaType = kind === 'video' ? 'video/webm' : 'image/jpeg';
  const file = `${id}.${ext[mediaType]}`;
  await fs.mkdir(MOMENTS_DIR, { recursive: true, mode: 0o700 });
  const target = path.join(MOMENTS_DIR, file);
  const tmp = `${target}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  const out = { file, mediaType, bytes: data.length };
  if (kind === 'image') out.source = spec.source === 'camera' ? 'camera' : 'screen';
  if (kind === 'video' && Number.isFinite(spec.seconds)) out.seconds = Math.round(Math.max(0, spec.seconds) * 10) / 10;
  return out;
}
// The oldest moments go once there are more than MAX_MOMENTS; caller removes their media after save() succeeds.
function trim(M) {
  if (M.moments.length <= MAX_MOMENTS) return [];
  M.moments.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return M.moments.splice(0, M.moments.length - MAX_MOMENTS);
}

const autoTitle = (text) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > 64 ? `${clean.slice(0, 63)}…` : clean;
};

/**
 * Saves a moment: title, description (what it is / what's on screen), note (the user's own words), tags and optional
 * media: an image ({ data: Buffer, mediaType, source?: 'screen' | 'camera' }) and/or a video ({ data: Buffer, mediaType,
 * seconds? }). Throws when it would be empty. Returns the saved moment.
 */
export function saveMoment(input = {}) {
  const o = input ?? {};
  return locked(async () => {
    const title = oneLine(o.title, MAX_TITLE), description = lines(o.description, MAX_DESC), note = lines(o.note, MAX_NOTE);
    if (!title && !description && !note) throw new Error('A moment needs a title, a description or a note.');
    const tags = cleanTags(o.tags), M = load(), id = newId(M);
    // Strictly after any saved moment, so two saved in the same millisecond still list newest first.
    const prev = M.moments.reduce((mx, x) => Math.max(mx, x.createdAt ?? 0, x.at ?? 0), 0);
    const now = Math.max(Date.now(), prev + 1);
    let image = null, video = null;
    try {
      image = await writeMedia(id, 'image', o.image);
      video = await writeMedia(id, 'video', o.video);
    } catch (e) {
      // A half-saved moment keeps no orphan file.
      for (const f of [image, video]) if (f?.file) await fs.rm(path.join(MOMENTS_DIR, path.basename(f.file)), { force: true }).catch(() => {});
      throw e;
    }
    const m = {
      id, at: Number.isFinite(o.at) ? o.at : now, title: title || autoTitle(description || note), description, note, tags, image, video,
      source: o.source ? oneLine(o.source, 40) : null, createdAt: now, updatedAt: now,
    };
    M.moments.push(m);
    const gone = trim(M);
    await save(M);
    for (const g of gone) await dropMedia(g);
    return copy(m);
  });
}

/** All moments, most recent first. */
export const listMoments = () => load().moments.slice().sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map(copy);

export function getMoment(id) {
  const m = load().moments.find((x) => x.id === id);
  return m ? copy(m) : null;
}

/** The saved image's path on disk, or null when the moment has none (or its file is gone). */
export function momentImagePath(m) {
  const file = mediaPathOf(typeof m === 'string' ? getMoment(m) : m, 'image');
  return file && existsSync(file) ? file : null;
}

/** A saved image as base64 for looking at it again: { path, mediaType, data }, or null. */
export function readMomentImage(id) {
  const m = getMoment(id), file = momentImagePath(m);
  if (!file) return null;
  return { path: file, mediaType: m.image.mediaType ?? 'image/jpeg', data: readFileSync(file).toString('base64') };
}

/** The saved video's path on disk, or null when the moment has none (or its file is gone). */
export function momentVideoPath(m) {
  const file = mediaPathOf(typeof m === 'string' ? getMoment(m) : m, 'video');
  return file && existsSync(file) ? file : null;
}

/** A saved video as base64 for the panel's player: { path, mediaType, data }, or null. */
export function readMomentVideo(id) {
  const m = getMoment(id), file = momentVideoPath(m);
  if (!file) return null;
  return { path: file, mediaType: m.video.mediaType ?? 'video/webm', data: readFileSync(file).toString('base64') };
}

// A date given as YYYY-MM-DD (a whole local day) or any ISO-ish timestamp. Returns [startMs, endExclusiveMs].
function readDate(s) {
  const raw = String(s ?? '').trim();
  if (!raw) return null;
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (d) {
    const y = Number(d[1]), mo = Number(d[2]), day = Number(d[3]);
    const start = new Date(y, mo - 1, day);
    if (start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== day) {
      throw new Error(`Couldn't read the date "${raw}". Use YYYY-MM-DD (like 2026-12-19).`);
    }
    return [start.getTime(), new Date(y, mo - 1, day + 1).getTime()];
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error(`Couldn't read the date "${raw}". Use YYYY-MM-DD (like 2026-12-19).`);
  return [ms, ms + 1];
}

/**
 * Searches moments by words (title, description, note, tags), a tag, and a date range (from / to, YYYY-MM-DD or an
 * ISO date; both ends count the whole day). Best matches first, then newest.
 */
export function searchMoments(query = '', { from, to, tag, limit = 20 } = {}) {
  const q = String(query ?? '').trim().toLowerCase(), cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const lo = readDate(from), hi = readDate(to);
  if (lo && hi && lo[0] > hi[0]) throw new Error('from is after to.');
  const qt = tokens(q), wantTag = tag ? oneLine(tag, 40).toLowerCase().replace(/^#/, '').replace(/\s+/g, '-') : '';
  const out = [];
  for (const m of load().moments) {
    const at = m.at ?? 0;
    if (lo && at < lo[0]) continue;
    if (hi && at >= hi[1]) continue;
    if (wantTag && !(m.tags ?? []).includes(wantTag)) continue;
    if (!q) { out.push({ m, score: 0 }); continue; }
    const hay = doc(m).toLowerCase();
    let score = hay.includes(q) ? 12 : 0;
    for (const w of qt) if (hay.includes(w)) score += 4;
    if (score > 0) out.push({ m, score });
  }
  out.sort((a, b) => b.score - a.score || (b.m.at ?? 0) - (a.m.at ?? 0));
  return out.slice(0, cap).map(({ m }) => copy(m));
}

/** Updates a saved moment's title, description, note or tags. Null when there's no such moment. */
export function updateMoment(id, patch = {}) {
  return locked(async () => {
    const M = load(), m = M.moments.find((x) => x.id === id);
    if (!m) return null;
    if (patch.title !== undefined) {
      const title = oneLine(patch.title, MAX_TITLE);
      if (!title) throw new Error('A moment needs a title.');
      m.title = title;
    }
    if (patch.description !== undefined) m.description = lines(patch.description, MAX_DESC);
    if (patch.note !== undefined) m.note = lines(patch.note, MAX_NOTE);
    if (patch.tags !== undefined) m.tags = cleanTags(patch.tags);
    if (!m.title && !m.description && !m.note) throw new Error('A moment needs a title, a description or a note.');
    m.updatedAt = Date.now();
    await save(M);
    return copy(m);
  });
}

/** Deletes a moment and its image and video; returns what it was, or null when there was none. */
export function forgetMoment(id) {
  return locked(async () => {
    const M = load(), i = M.moments.findIndex((x) => x.id === id);
    if (i < 0) return null;
    const [m] = M.moments.splice(i, 1);
    await save(M);
    await dropMedia(m);
    return copy(m);
  });
}

/** Deletes every moment (and its media); returns how many there were. */
export async function clearMoments() {
  return locked(async () => {
    const M = load(), n = M.moments.length;
    for (const m of M.moments) await dropMedia(m);
    M.moments = [];
    await save(M);
    return n;
  });
}

/** YYYY-MM-DD HH:MM in local time, for lists and tool results. */
export function whenText(ms) {
  const d = new Date(Number(ms) || 0), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Short tags for a moment's media: [screenshot] / [camera photo] / [video]. */
const mediaTags = (m) => [m.image ? (m.image.source === 'camera' ? '[camera photo]' : '[screenshot]') : '', m.video ? '[video]' : ''].filter(Boolean).join(' ');

/** One line for a list: id, when, title and the first words of what it was (and whether it has media). */
export function momentLine(m) {
  const bits = [m.description, m.note].filter(Boolean).join(' ');
  const brief = bits.length > 120 ? `${bits.slice(0, 119).replace(/\s+\S*$/, '')}…` : bits;
  const media = mediaTags(m);
  return `${m.id} (${whenText(m.at)})${media ? ` ${media}` : ''} ${m.title}${brief ? ` — ${brief}` : ''}${m.tags?.length ? ` [${m.tags.join(', ')}]` : ''}`;
}

/** Everything saved in a moment, for search hits and viewing one again. */
export function momentDetail(m) {
  const media = [
    m.image ? `Image: ${m.image.source === 'camera' ? 'camera photo' : 'screenshot'} (${m.image.mediaType ?? 'image/jpeg'}, ${m.image.bytes ?? 0} bytes)` : '',
    m.video ? `Video: ${m.video.mediaType ?? 'video/webm'}${m.video.seconds ? `, ${m.video.seconds}s` : ''} (${m.video.bytes ?? 0} bytes)` : '',
  ];
  return [momentLine(m), m.description ? `Description: ${m.description}` : '', m.note ? `Note: ${m.note}` : '', ...media].filter(Boolean).join('\n');
}

/** Recent moments, one line each, for the live state's memory section. */
export const momentsIndex = (limit = 6, list = listMoments()) => list.slice(0, limit).map((m) => {
  const media = mediaTags(m);
  return `- ${m.id} (${whenText(m.at).slice(0, 10)}): ${m.title}${m.description ? ` — ${m.description.replace(/\s+/g, ' ').slice(0, 110)}` : ''}${media ? ` ${media}` : ''}`;
}).join('\n');
