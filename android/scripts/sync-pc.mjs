// Copies the PC app's exact LED-panel assets (fonts, CSS, animated Jarvis canvases, What's New) into android/www/
// so the Android app stays visually identical to the desktop panel with a single source of truth.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..');
const www = path.join(root, 'www');

const copies = [
  ['showcase/onboarding/fonts/doto.woff2', 'fonts/doto.woff2'],
  ['showcase/onboarding/fonts/martian-mono.woff2', 'fonts/martian-mono.woff2'],
  ['showcase/onboarding/fonts/readex-pro-arabic.woff2', 'fonts/readex-pro-arabic.woff2'],
  ['showcase/onboarding/onboarding.css', 'onboarding.css'],
  ['showcase/panel/panel.css', 'panel.css'],
  ['showcase/panel/whatsnew.json', 'whatsnew.json'],
  ['showcase/jarvis/core.js', 'jarvis/core.js'],
  ['showcase/jarvis/jarvis.js', 'jarvis/jarvis.js'],
  ['showcase/jarvis/people.js', 'jarvis/people.js'],
  ['showcase/jarvis/10-dither.js', 'jarvis/10-dither.js'],
];

for (const [srcRel, dstRel] of copies) {
  const src = path.join(repo, srcRel);
  const dst = path.join(www, dstRel);
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.copyFile(src, dst);
}
// Sync app version from PC tauri.conf.json into a small JS-importable JSON file.
const conf = JSON.parse(await fs.readFile(path.join(repo, 'showcase/tauri/src-tauri/tauri.conf.json'), 'utf8'));
await fs.writeFile(path.join(www, 'version.json'), JSON.stringify({ version: conf.version }, null, 2) + '\n');
console.log(`Synced ${copies.length} PC assets + version.json (${conf.version}) into android/www/`);
