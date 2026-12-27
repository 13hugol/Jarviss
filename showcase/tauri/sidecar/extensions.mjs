// Extensions: custom panels and mini-tools the user (or the assistant) builds on the fly, without rebuilding the app.
// Each is ~/Jarvis/Extensions/<slug>/extension.json: { name, description, ui }, where ui is a declarative CustomUI
// spec (draw.mjs) drawn by the overlay's own card code. Only data is saved and drawn; no model-written code ever runs.
// Every save passes the same screening as a skill (safety.mjs) plus checkCustomUI and checkLink, and loses its keys.
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactKeys } from './diagnostics.mjs';
import { BLOCK, checkDrawAction, checkLink, checkSkill } from './safety.mjs';
import { CustomUI, checkCustomUI } from './draw.mjs';
import { slugOf } from './skills.mjs';
import { jarvisRoot } from './store.mjs';

export const EXTENSIONS_DIR = path.join(jarvisRoot(), 'Extensions');
export const MAX_EXTENSIONS = 60, MAX_NAME = 60, MAX_DESC = 200;

const oneLine = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const fileOf = (slug) => path.join(EXTENSIONS_DIR, slug, 'extension.json');
const redactDeep = (v) => (typeof v === 'string' ? redactKeys(v) : Array.isArray(v) ? v.map(redactDeep)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) : v);

/** Why an extension can't be saved, in words fit to pass on; null when it's fine. */
export function screenExtension(ext) {
  const name = oneLine(ext?.name, MAX_NAME), desc = oneLine(ext?.description, MAX_DESC);
  const problems = [];
  if (!slugOf(name)) problems.push('An extension needs a name: letters, digits and dashes, up to 48 characters, like "habit-tracker".');
  if (!desc) problems.push('An extension needs a one-line description saying what it shows.');
  const parsed = CustomUI.safeParse(redactDeep(ext?.ui ?? {}));
  if (!parsed.success) {
    const why = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'ui'}: ${i.message}`).join('; ');
    return [...problems, `The extension's ui isn't valid (${why}).`].join(' ');
  }
  const ui = parsed.data;
  problems.push(...checkCustomUI(ui));
  for (const s of ui.sources ?? []) {
    const v = checkLink(s.url);
    if (v.level === BLOCK) problems.push(`source "${s.name}": ${v.reason}`);
  }
  for (const a of ui.actions ?? []) {
    const v = checkDrawAction({ kind: 'button', action: a });
    if (v.level === BLOCK) problems.push(`action "${a.label}": ${v.reason}`);
  }
  const text = [name, desc, ui.title, ui.heading, ui.text, ...(ui.items ?? []), ...(ui.sources ?? []).map((s) => s.name),
    ...(ui.actions ?? []).flatMap((a) => [a.label, a.value])].filter(Boolean).join('\n');
  const v = checkSkill(text);
  if (v.level === BLOCK) problems.push(v.reason.replace(/^That skill can't be saved: /, "That extension can't be saved: "));
  return problems.length ? problems.join(' ') : null;
}

/** The cleaned, screened spec to save (throws when screenExtension finds a problem). */
function cleaned(ext) {
  const why = screenExtension(ext);
  if (why) throw new Error(why);
  const ui = CustomUI.parse(redactDeep(ext?.ui ?? {}));
  return { name: oneLine(ext?.name, MAX_NAME), description: oneLine(ext?.description, MAX_DESC), ui };
}

function readOne(slug) {
  const file = fileOf(slug);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const name = oneLine(raw?.name || slug, MAX_NAME), description = oneLine(raw?.description, MAX_DESC);
    const parsed = CustomUI.safeParse(raw?.ui ?? {});
    if (!name || !description || !parsed.success || checkCustomUI(parsed.data).length) return null;
    const st = statSync(file);
    return { slug, name, description, ui: parsed.data, path: file, updatedAt: st.mtimeMs };
  } catch { return null; }
}

/** Every saved extension, newest change first (summary only: slug, name, description, updatedAt). */
export function listExtensions() {
  let names = [];
  try { names = readdirSync(EXTENSIONS_DIR); } catch { return []; }
  const out = [];
  for (const slug of names) {
    if (slug.startsWith('.') || !slugOf(slug) || slugOf(slug) !== slug) continue; // hidden folder or not ours
    const e = readOne(slug);
    if (!e) continue;
    out.push({ slug: e.slug, name: e.name, description: e.description, updatedAt: e.updatedAt });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** One extension by name or slug, with its ui spec; null when there's none. */
export function readExtension(name) {
  const slug = slugOf(name);
  if (!slug || !existsSync(fileOf(slug))) return null;
  return readOne(slug);
}

/** Creates or replaces an extension. Throws (with a reason fit to pass on) when it's empty, unsafe, invalid or one too many. */
export async function saveExtension({ name, description, ui }) {
  const ext = cleaned({ name, description, ui });
  const slug = slugOf(ext.name);
  const had = existsSync(fileOf(slug));
  if (!had && listExtensions().length >= MAX_EXTENSIONS) throw new Error(`There are already ${MAX_EXTENSIONS} extensions, the most there can be. Remove one first.`);
  const file = fileOf(slug);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ name: ext.name, description: ext.description, ui: ext.ui }, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return { slug, ...ext, path: file, created: !had };
}

/** Deletes an extension's folder; the extension it was, or null. */
export async function deleteExtension(name) {
  const e = readExtension(name);
  if (!e) return null;
  await fs.rm(path.dirname(e.path), { recursive: true, force: true });
  return e;
}

/** One line per extension, for the live state's memory section. */
export const extensionIndex = (list = listExtensions()) => list.map((e) => `- ${e.slug}: ${e.description}`).join('\n');
