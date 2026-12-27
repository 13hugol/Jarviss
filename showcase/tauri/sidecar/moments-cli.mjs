#!/usr/bin/env node
// Search and update Jarvis's moments memory (things to remember: screenshots, camera photos, videos, notes,
// descriptions and tags, indexed in ~/Jarvis/Data/moments.json; media in ~/Jarvis/Moments). Used from OpenCode or a terminal:
//   node moments-cli.mjs list [--tag T] [--limit 30] [--json]
//   node moments-cli.mjs search "words" [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--tag T] [--limit 10] [--json]
//   node moments-cli.mjs get <id> [--json]
//   node moments-cli.mjs add "Title" [--description D] [--note N] [--tags "a,b"] [--image FILE [--source camera|screen]] [--video FILE]
//   node moments-cli.mjs update <id> [--title T] [--description D] [--note N] [--tags "a,b"]
//   node moments-cli.mjs remove <id>
// JARVIS_DATA_DIR (as in tests) or HOME select which Jarvis data folder is used.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { clearMoments, forgetMoment, getMoment, listMoments, momentDetail, momentLine, saveMoment, searchMoments, updateMoment } from './moments.mjs';
import { flushWrites } from './store.mjs';

const MEDIA_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.webm': 'video/webm', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };
function readMedia(file) {
  const p = String(file), mediaType = MEDIA_TYPES[path.extname(p).toLowerCase()];
  if (!mediaType) throw new Error(`Can't tell the media type of ${p}. Use .jpg, .png, .webp, .webm, .mp4 or .mov.`);
  return { data: readFileSync(p), mediaType };
}

const argv = process.argv.slice(2);
const [cmd = 'list', ...rest] = argv;
const opt = {}, pos = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--json') { opt.json = true; continue; }
  if (a === '--yes') { opt.yes = true; continue; }
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    if (eq > 0) { opt[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2), next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { opt[key] = next; i++; } else opt[key] = true;
    continue;
  }
  pos.push(a);
}
const tags = (v) => String(v ?? '').split(',').map((s) => s.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-')).filter(Boolean);
const textOpt = (k) => {
  if (opt[k] === undefined) return undefined;
  if (typeof opt[k] !== 'string') throw new Error(`--${k} needs a value.`);
  return opt[k];
};
const print = (data, text) => { if (opt.json) console.log(JSON.stringify(data, null, 2)); else console.log(text); };

try {
  if (cmd === 'list') {
    let all = listMoments();
    if (opt.tag !== undefined) {
      const want = textOpt('tag').trim().replace(/^#/, '').toLowerCase().replace(/\s+/g, '-');
      all = all.filter((m) => m.tags.includes(want));
    }
    const lim = Math.max(1, Math.min(100, Number(opt.limit) || 30));
    const out = all.slice(0, lim);
    print(out, out.length ? out.map(momentLine).join('\n') : 'No moments saved yet.');
  } else if (cmd === 'search') {
    const q = pos.join(' ').trim();
    const hits = searchMoments(q, { from: textOpt('from'), to: textOpt('to'), tag: textOpt('tag'), limit: Number(opt.limit) || 10 });
    print(hits, hits.length ? hits.map(momentDetail).join('\n\n') : q ? `No moments match "${q}".` : 'No moments match.');
  } else if (cmd === 'get') {
    const id = pos[0];
    if (!id) throw new Error('Give an id: node moments-cli.mjs get <id>');
    const m = getMoment(id);
    if (!m) throw new Error(`No moment with id ${id}.`);
    const mediaFiles = [
      m.image?.file ? `${m.image.source === 'camera' ? 'Camera photo' : 'Screenshot'}: ~/Jarvis/Moments/${m.image.file}` : '',
      m.video?.file ? `Video: ~/Jarvis/Moments/${m.video.file}` : '',
    ].filter(Boolean);
    print(m, `${momentDetail(m)}${mediaFiles.length ? `\n${mediaFiles.join('\n')}` : ''}`);
  } else if (cmd === 'add') {
    const title = pos.join(' ').trim();
    if (!title) throw new Error('Give the moment a title: node moments-cli.mjs add "Title" [--description D] [--note N]');
    const imageFile = textOpt('image'), videoFile = textOpt('video'), srcKind = textOpt('source');
    const image = imageFile ? { ...readMedia(imageFile), source: srcKind === 'camera' ? 'camera' : 'screen' } : null;
    const video = videoFile ? readMedia(videoFile) : null;
    const m = await saveMoment({ title, description: textOpt('description'), note: textOpt('note'), tags: opt.tags !== undefined ? tags(textOpt('tags')) : undefined, image, video, source: 'cli' });
    print(m, `Saved moment ${m.id}: ${m.title}`);
  } else if (cmd === 'update') {
    const id = pos.shift();
    if (!id) throw new Error('Give an id: node moments-cli.mjs update <id> [--note N]');
    const patch = {};
    if (opt.title !== undefined) patch.title = textOpt('title');
    if (opt.description !== undefined) patch.description = textOpt('description');
    if (opt.note !== undefined) patch.note = textOpt('note');
    if (opt.tags !== undefined) patch.tags = tags(textOpt('tags'));
    if (pos.length) {
      if (opt.note !== undefined) patch.note = [patch.note, ...pos].join(' ');
      else if (opt.description !== undefined) patch.description = [patch.description, ...pos].join(' ');
      else patch.note = pos.join(' ');
    }
    const m = await updateMoment(id, patch);
    if (!m) throw new Error(`No moment with id ${id}.`);
    print(m, `Updated moment ${m.id}: ${m.title}`);
  } else if (cmd === 'remove') {
    const id = pos[0];
    if (!id) throw new Error('Give an id: node moments-cli.mjs remove <id>');
    const m = await forgetMoment(id);
    if (!m) throw new Error(`No moment with id ${id}.`);
    print(m, `Forgot moment ${m.id}: ${m.title}`);
  } else if (cmd === 'clear') {
    if (!opt.yes) throw new Error('clear removes every saved moment; pass --yes to confirm.');
    const n = await clearMoments();
    print({ cleared: n }, `Cleared ${n} moment${n === 1 ? '' : 's'}.`);
  } else {
    throw new Error(`Unknown command "${cmd}". Use list, search, get, add, update, remove or clear.`);
  }
  await flushWrites();
} catch (e) {
  console.error(e?.message ?? e);
  process.exitCode = 1;
}
