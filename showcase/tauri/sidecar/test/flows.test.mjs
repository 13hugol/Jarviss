// Custom flows memory (store.mjs), its assistant tools (tools.mjs), the CLI OpenCode uses, live motion in ink.js,
// and the "made by Bhugol Gautam" attribution. Run: npm test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addFlow, clearFlows, getFlow, listFlows, recordStatement, removeFlow, searchFlows, updateFlow } from '../store.mjs';
import { createTools } from '../tools.mjs';
import { aboutJarvis } from '../about.mjs';
import { LITE_TOOLS, liteSystem } from '../lite.mjs';
import { agentSystem } from '../agents.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const noop = async () => {};
const { tools } = createTools({ allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
const names = new Set(tools.map((t) => t.name));
for (const n of ['remember_flow', 'search_flows', 'list_flows', 'update_flow']) assert.ok(names.has(n), `tool ${n} is registered`);

// ---- store: save, dedupe, search by index and phrase, update with notes, remove
const a = await addFlow({ text: 'Set up my portfolio site with a projects page', title: 'Portfolio site', steps: ['pick a template', 'write a projects page'], tags: ['website'] });
assert.match(a.id, /^fl[0-9a-f]{6}$/);
assert.equal(a.status, 'open');
assert.equal(a.title, 'Portfolio site');
assert.equal(searchFlows('portfolio projects page')[0].id, a.id, 'search finds the flow by its words');
assert.equal(searchFlows('template')[0].id, a.id, 'search finds steps through the index');
assert.equal(searchFlows('nothingrelatedhere').length, 0);
const dup = await addFlow('Set up my portfolio site with a projects page');
assert.equal(dup.id, a.id, 'the same statement updates the existing flow');
assert.equal(listFlows().length, 1);
const b = await updateFlow(a.id, { status: 'active', addStep: 'add contact form', note: 'Started the homepage' });
assert.equal(b.status, 'active');
assert.deepEqual(b.steps, ['pick a template', 'write a projects page', 'add contact form']);
assert.equal(b.history.at(-1).note, 'Started the homepage');
assert.equal(getFlow(a.id).status, 'active');
assert.equal(await updateFlow(a.id, { status: 'bogus' }).catch((e) => e.message), 'status must be open, active, done, paused or dropped.');

// ---- every statement is recorded automatically and indexed
const s = await recordStatement('Remind me to book a dentist appointment next week', { mode: 'classic' });
assert.equal(s.kind, 'statement');
assert.equal(s.source, 'classic');
assert.equal(searchFlows('dentist appointment')[0].id, s.id);
assert.equal((await recordStatement('   ')), null, 'blank statements are ignored');
assert.equal((await recordStatement('')), null);

// ---- assistant tools work on the same memory
const byTool = async (name, args) => tools.find((t) => t.name === name).execute(args, {});
const saved = await byTool('remember_flow', { text: 'Publish the Jarvis release notes', title: 'Release notes', steps: ['draft', 'publish'] });
assert.match(saved, /Saved flow fl/);
const found = await byTool('search_flows', { query: 'release notes' });
assert.match(found, /Release notes/);
const listed = await byTool('list_flows', { status: 'open' });
assert.match(listed, /Release notes/);
const id = searchFlows('Publish the Jarvis release notes')[0].id;
const updated = await byTool('update_flow', { id, status: 'done', note: 'Published' });
assert.match(updated, /\(done\)/);
await assert.rejects(() => byTool('update_flow', { id: 'flnope', status: 'done' }), /No flow with id/);

// ---- persistent multi-turn plans (manage_plan)
assert.ok(names.has('manage_plan'), 'tool manage_plan is registered');
const pCreate = await byTool('manage_plan', { action: 'create', title: 'Test plan', steps: ['Step A', 'Step B', 'Step C'] });
assert.match(pCreate, /Created plan fl.*0\/3.*Step A/);
const pid = searchFlows('Test plan')[0].id;
assert.match(await byTool('manage_plan', { action: 'status' }), /active 0\/3.*Test plan/);
assert.match(await byTool('manage_plan', { action: 'pause', id: pid }), /Paused plan/);
assert.match(await byTool('manage_plan', { action: 'resume', id: pid }), /\[active 0\/3\].*Step A/);
assert.match(await byTool('manage_plan', { action: 'next', id: pid, note: 'done A' }), /\[active 1\/3\].*Step B/);
assert.match(await byTool('manage_plan', { action: 'skip', id: pid, note: 'n/a' }), /\[active 2\/3\].*Step C/);
assert.match(await byTool('manage_plan', { action: 'next', id: pid }), /completed — all 3 steps done/);
const p2Create = await byTool('manage_plan', { action: 'create', title: 'Abort plan', steps: ['X', 'Y'] });
assert.match(p2Create, /Created plan/);
const p2Id = searchFlows('Abort plan')[0].id;
assert.match(await byTool('manage_plan', { action: 'cancel', id: p2Id }), /Cancelled plan/);

// ---- CLI for OpenCode: JSON output and search
const cli = fileURLToPath(new URL('../flows-cli.mjs', import.meta.url));
const cliSearch = spawnSync(process.execPath, [cli, 'search', 'portfolio site', '--json'], { encoding: 'utf8' });
assert.equal(cliSearch.status, 0, cliSearch.stderr);
const hits = JSON.parse(cliSearch.stdout);
assert.ok(hits.some((f) => f.id === a.id), 'CLI search finds the saved flow');
const cliAdd = spawnSync(process.execPath, [cli, 'add', 'Flow from OpenCode', '--title', 'OpenCode flow', '--steps', 'one | two'], { encoding: 'utf8' });
assert.equal(cliAdd.status, 0, cliAdd.stderr);
assert.match(cliAdd.stdout, /OpenCode flow/);
assert.equal(searchFlows('OpenCode flow').length, 1);

// ---- removal and clearing
assert.equal((await removeFlow(s.id)).id, s.id);
assert.ok(await clearFlows() >= 2);
assert.equal(listFlows().length, 0);
assert.equal(searchFlows('portfolio').length, 0);

// ---- live motion is wired for every card and diagram (graphs, tables, tools), and stops with reduced motion
const ink = readFileSync(new URL('../../../jarvis/ink.js', import.meta.url), 'utf8');
for (const title of [
  "title: m.title || 'answer'", "title: m.title || 'graph'", "title: m.title || 'table'", "title: m.title || 'bars'",
  "title: m.title || 'timeline'", "title: m.title || 'map'", "title: m.title || 'math'", "title: m.title || 'figure'",
  "title: 'molecule'", "title: 'mind map'", "title: 'list'", "title: m.label || 'clipping'", "title: 'sources'",
  "title: 'photo'", "title: m.title || m.label || 'model'", "title: m.title || 'flow'", "title: m.title || 'quiz'",
  "title: m.title || 'panel'",
]) {
  const at = ink.indexOf(title);
  assert.ok(at >= 0, `ink has ${title}`);
  const line = ink.slice(at, ink.indexOf('\n', at));
  assert.match(line, /live: .*reduced\(\)/, `${title} keeps a live callback guarded by reduced()`);
}
// Cards without a title bar: legend has a pulsing key, note and ticket a live sheen/tear line, medal a guarded glint.
{
  const at = ink.indexOf('rad = 4 + (reduced()');
  assert.ok(at >= 0, 'ink has the legend');
  assert.match(ink.slice(at, ink.indexOf('\n', at)), /live: .*reduced\(\)/, 'legend keeps a live callback guarded by reduced()');
  assert.ok((ink.match(/bar: false, edge: true, live: \(\) => !reduced\(\) \}/g) || []).length >= 2, 'note and ticket keep live callbacks guarded by reduced()');
  assert.match(ink, /bar: false, edge: true, live: \(\) => !reduced\(\) && sp >= 1 \}/, 'medal keeps a live callback guarded by reduced()');
}

// ---- attribution: made by Bhugol Gautam
assert.match(aboutJarvis({ looks: ['JARVIS'], mac: false, linux: false, snap: false, pointer: false, voice: false, hotkeys: false }), /made by Bhugol Gautam/);
assert.match(liteSystem({ name: 'JARVIS', body: 'a little robot', user: 'Sam', version: '1.0', panel: 'the panel', voice: false }), /made by Bhugol Gautam/);
const side = readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
assert.match(side, /made by Bhugol Gautam \(based on Roamies by Ken Kai; Mac, Windows and Linux\)/);
assert.match(side, /If asked who made you or Jarvis, say Jarvis was made by Bhugol Gautam\./);

// ---- Gemini 4 Live: the Live prompt carries the attribution and flows guidance, its memory lists tracked
// flows, and finished user turns are recorded into flows memory as they are heard.
const liveSys = side.slice(side.indexOf('const liveSystem = '), side.indexOf('const liveSystem = ') + 180);
assert.match(liveSys, /\$\{system\(\)\}\\n\\n\$\{l\.turn\}\\n\$\{l\.memory\}/, 'Live uses the same prompt as Classic plus its live state and memory');
const lp = side.slice(side.indexOf('const livePrompt = '), side.indexOf('return { turn, memory };', side.indexOf('const livePrompt = ')));
assert.match(lp, /const tracked = listFlows\(\)\.filter/, 'Live memory reads tracked flows');
assert.match(lp, /Flows you're tracking \(update_flow changes them; search_flows finds them all and every past statement\)/);
assert.match(side, /onUserTurn: \(text\) => \{ if \(!liveTranslateSession\) recordStatement\(text, \{ mode: 'live' \}\)/, 'Live records each user turn into flows memory');
assert.match(side, /tools: config\.lite \? tools\.filter\(\(t\) => LITE_TOOLS\.has\(t\.name\)\) : tools, system: liveSystem/, 'Live in Lite mode gets only the Lite tools');

// ---- every model surface: Lite (small/local models), Duplex 1, and background agents all get the attribution;
// Lite and Duplex get the flow tools and flows guidance too.
for (const n of ['remember_flow', 'search_flows', 'list_flows', 'update_flow']) assert.ok(LITE_TOOLS.has(n), `Lite includes ${n}`);
assert.match(liteSystem({ name: 'JARVIS', body: 'a little robot', user: 'Sam', version: '1.0', panel: 'the panel', voice: false }),
  /Flows memory: every statement Sam makes is recorded automatically; use remember_flow, update_flow, search_flows and list_flows/);
assert.match(side.slice(side.indexOf('const duplexSystem = '), side.indexOf('const duplexSystem = ') + 1200),
  /If asked who made you or Jarvis, say Jarvis was made by Bhugol Gautam\.[^`]*Flows memory: every statement \$\{userName\} makes is recorded automatically; use remember_flow, search_flows, list_flows and update_flow/,
  'Duplex carries the attribution and flows guidance');
assert.match(agentSystem('maker', { dir: '/x', userName: 'Sam' }), /Jarvis, a desktop app made by Bhugol Gautam\. If asked who made Jarvis, say Jarvis was made by Bhugol Gautam\./, 'background agents on any model know who made Jarvis');

console.log('flows tests: passed');
