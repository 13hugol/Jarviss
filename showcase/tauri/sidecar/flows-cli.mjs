#!/usr/bin/env node
// Search and update Jarvis's custom flows memory (every user statement and workflow, indexed in
// ~/Jarvis/Data/flows.json). Used from OpenCode or a terminal:
//   node flows-cli.mjs list [--status open] [--limit 30] [--json]
//   node flows-cli.mjs search "the words I remember" [--limit 10] [--json]
//   node flows-cli.mjs get <id> [--json]
//   node flows-cli.mjs add "text of the flow" [--title T] [--status open|active|done|paused|dropped] [--steps "a | b"] [--tags "a,b"]
//   node flows-cli.mjs update <id> [--title T] [--text T] [--status S] [--note N] [--add-step S] [--steps "a | b"] [--tags "a,b"]
//   node flows-cli.mjs remove <id>
// JARVIS_DATA_DIR (as in tests) or HOME select which Jarvis data folder is used.
import { addFlow, clearFlows, flushWrites, getFlow, listFlows, removeFlow, searchFlows, updateFlow } from './store.mjs';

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
const list = (v) => String(v ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const tags = (v) => String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const fmt = (f) => `${f.id} [${f.status}] ${f.title}${f.steps?.length ? `\n  steps: ${f.steps.join(' → ')}` : ''}${f.history?.at(-1) ? `\n  latest: ${f.history.at(-1).note}` : ''}`;
const print = (data, text) => { if (opt.json) console.log(JSON.stringify(data, null, 2)); else console.log(text); };

try {
  if (cmd === 'list') {
    let all = listFlows();
    if (opt.status) all = all.filter((f) => f.status === opt.status);
    const lim = Math.max(1, Math.min(100, Number(opt.limit) || 30));
    const out = all.slice(0, lim);
    print(out, out.length ? out.map(fmt).join('\n') : 'No flows saved yet.');
  } else if (cmd === 'search') {
    const q = pos.join(' ').trim();
    if (!q) throw new Error('Give a search query: node flows-cli.mjs search "words"');
    const hits = searchFlows(q, Number(opt.limit) || 10);
    print(hits, hits.length ? hits.map((f) => `${fmt(f)}\n  ${f.text}`).join('\n\n') : `No flows match "${q}".`);
  } else if (cmd === 'get') {
    const id = pos[0];
    if (!id) throw new Error('Give an id: node flows-cli.mjs get <id>');
    const f = getFlow(id);
    if (!f) throw new Error(`No flow with id ${id}.`);
    print(f, `${fmt(f)}\n\n${f.text}${f.history?.length ? `\n\nHistory:\n${f.history.map((h) => `- ${new Date(h.at).toISOString()} ${h.note}`).join('\n')}` : ''}`);
  } else if (cmd === 'add') {
    const text = pos.join(' ').trim();
    if (!text) throw new Error('Give the flow text: node flows-cli.mjs add "text"');
    const f = await addFlow({ text, title: opt.title, status: opt.status, steps: opt.steps ? list(opt.steps) : undefined, tags: opt.tags ? tags(opt.tags) : undefined });
    print(f, `Saved ${f.id}: ${f.title} (${f.status})`);
  } else if (cmd === 'update') {
    const id = pos.shift();
    if (!id) throw new Error('Give an id: node flows-cli.mjs update <id> [--status ...]');
    const patch = {};
    if (opt.title !== undefined) patch.title = opt.title;
    if (opt.text !== undefined) patch.text = [opt.text, ...pos].join(' ');
    if (opt.status !== undefined) patch.status = opt.status;
    if (opt.note !== undefined) patch.note = [opt.note, ...pos].join(' ');
    if (opt['add-step'] !== undefined) patch.addStep = [opt['add-step'], ...pos].join(' ');
    if (opt.steps !== undefined) patch.steps = list(opt.steps);
    if (opt.tags !== undefined) patch.tags = tags(opt.tags);
    if (!Object.keys(patch).length && pos.length) patch.note = pos.join(' ');
    const f = await updateFlow(id, patch);
    if (!f) throw new Error(`No flow with id ${id}.`);
    print(f, `Updated ${f.id}: ${f.title} (${f.status})`);
  } else if (cmd === 'remove') {
    const id = pos[0];
    if (!id) throw new Error('Give an id: node flows-cli.mjs remove <id>');
    const f = await removeFlow(id);
    if (!f) throw new Error(`No flow with id ${id}.`);
    print(f, `Removed ${f.id}: ${f.title}`);
  } else if (cmd === 'clear') {
    if (!opt.yes) throw new Error('clear removes every saved flow; pass --yes to confirm.');
    const n = await clearFlows();
    print({ cleared: n }, `Cleared ${n} flow${n === 1 ? '' : 's'}.`);
  } else {
    throw new Error(`Unknown command "${cmd}". Use list, search, get, add, update, remove or clear.`);
  }
  await flushWrites();
} catch (e) {
  console.error(e?.message ?? e);
  process.exitCode = 1;
}
