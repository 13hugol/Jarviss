// The parent agent (parent.mjs): big jobs handed to OpenCode headless, managed as background jobs. A fake spawn
// plays OpenCode's side (`opencode run --format json` event lines); the gates, job bookkeeping, follow-ups by
// session and news on completion are the real ones. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createParent, resolveOpencodeBin } from '../parent.mjs';

const fakeChild = () => {
  const c = new EventEmitter();
  c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.pid = 4242; c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const setup = (opts = {}) => {
  const spawned = [], notes = [];
  const parent = createParent({
    parentOn: () => opts.on !== false,
    allowActions: () => opts.actions !== false,
    notify: (t) => notes.push(t),
    log: () => {},
    userName: 'Sam',
    modelDefault: () => (typeof opts.modelDefault === 'function' ? opts.modelDefault() : opts.modelDefault) ?? '',
    agentDefault: () => (typeof opts.agentDefault === 'function' ? opts.agentDefault() : opts.agentDefault) ?? '',
    home: opts.home ?? os.homedir(),
    defaultDir: () => opts.dir ?? os.tmpdir(),
    spawnImpl: (bin, args, o) => { const c = fakeChild(); spawned.push({ bin, args, o, c }); return c; },
    resolveBin: () => 'opencode-fake',
    killTree: (child) => { if (child) child.killed = true; },
    timeoutMs: 60_000,
  });
  return { parent, spawned, notes, tools: Object.fromEntries(parent.tools.map((t) => [t.name, t])) };
};
const send = (c, ev) => c.stdout.write(JSON.stringify(ev) + '\n');

// Binary resolution: $OPENCODE_BIN wins, then an installed app's CLI, then plain `opencode`.
assert.equal(resolveOpencodeBin({ env: { OPENCODE_BIN: 'C:\\oc\\opencode.exe' }, exists: () => true }), 'C:\\oc\\opencode.exe');
assert.match(resolveOpencodeBin({ env: {}, exists: (p) => p.endsWith('opencode-cli.exe'), home: 'C:\\Users\\sam' }), /OpenCode Rune.*opencode-cli\.exe$/);
assert.equal(resolveOpencodeBin({ env: {}, exists: () => false }), 'opencode');
assert.match(resolveOpencodeBin({ env: { LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local', HOME: 'C:\\elsewhere' }, exists: (p) => p.endsWith('opencode-cli.exe') }), /OpenCode Rune.*opencode-cli\.exe$/, 'LOCALAPPDATA wins over a stray HOME');

{ // Off or actions-off: refused before anything spawns, in words the model can pass on.
  const off = setup({ on: false });
  await assert.rejects(off.tools.delegate_opencode.execute({ task: 'big job' }), /parent agent \(OpenCode\) is off/);
  assert.equal(off.spawned.length, 0);
  const noact = setup({ actions: false });
  await assert.rejects(noact.tools.delegate_opencode.execute({ task: 'big job' }), /Allow File Edits & Commands/);
  assert.equal(noact.spawned.length, 0);
}

{ // A dispatch starts the job in the background with the right command; events fill session, tail and result.
  const { parent, tools, spawned, notes } = setup();
  const said = await tools.delegate_opencode.execute({ task: 'Refactor the parser', directory: os.tmpdir() });
  assert.match(said, /Started parent job oc1/);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, 'opencode-fake');
  assert.deepEqual(spawned[0].args.slice(0, 6), ['run', '--format', 'json', '--auto', '--title', 'Jarvis parent oc1']);
  assert.equal(spawned[0].args.at(-1), 'Refactor the parser');
  assert.equal(spawned[0].o.cwd, os.tmpdir());
  assert.equal(spawned[0].o.stdio[0], 'ignore', 'stdin ignored: a piped stdin would leave OpenCode waiting instead of running');
  const c = spawned[0].c;
  send(c, { type: 'step_start', sessionID: 'ses_abc', part: { type: 'step-start' } });
  send(c, { type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: 'Hel' } });
  send(c, { type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: 'lo' } });
  send(c, { type: 'tool_use', sessionID: 'ses_abc', part: { type: 'tool', tool: 'bash' } });
  c.stdout.write('not json at all\n');
  send(c, { type: 'step_finish', sessionID: 'ses_abc', part: { type: 'step-finish', reason: 'stop' } });
  await tick(); await tick();
  c.emit('close', 0);
  await tick();
  const j = parent.get('oc1');
  assert.equal(j.status, 'done');
  assert.equal(j.session, 'ses_abc');
  assert.equal(j.result, 'Hello');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Parent agent oc1 \(done\).*Hello/);
  assert.match(await tools.parent_status.execute({}), /oc1: done/);
  assert.match(await tools.parent_status.execute({ id: 'oc1' }), /result: Hello/);
  assert.match(await tools.parent_status.execute({ id: 'oc1' }), /tool: bash/);
  await assert.rejects(tools.parent_status.execute({ id: 'oc99' }), /No parent job oc99/);
}

{ // Follow-ups ride the same session; a missing folder is refused up front.
  const { tools, spawned } = setup();
  await assert.rejects(tools.delegate_opencode.execute({ task: 'x', directory: 'C:\\nonexistent-jarvis-parent-xyz' }), /no folder/i);
  assert.equal(spawned.length, 0);
  await tools.delegate_opencode.execute({ task: 'first part' });
  await tools.delegate_opencode.execute({ task: 'and the rest', session: 'ses_prev' });
  assert.ok(spawned[1].args.includes('--session'));
  assert.ok(spawned[1].args.includes('ses_prev'));
}

{ // Cancel stops the child and settles the job; a failed exit reports failed, both as news.
  const { parent, tools, spawned, notes } = setup();
  await tools.delegate_opencode.execute({ task: 'long thing' });
  assert.match(await tools.parent_cancel.execute({ id: 'oc1' }), /Stopping oc1/);
  assert.equal(spawned[0].c.killed, true);
  assert.equal(parent.get('oc1').status, 'stopped');
  await assert.rejects(tools.parent_cancel.execute({ id: 'oc1' }), /isn't running/);
  spawned[0].c.emit('close', null);
  await tick();
  assert.equal(parent.get('oc1').status, 'stopped', 'the late close does not overwrite a stop');
  await tools.delegate_opencode.execute({ task: 'broken thing' });
  spawned[1].c.emit('close', 1);
  await tick();
  assert.equal(parent.get('oc2').status, 'failed');
  assert.match(notes.at(-1), /Parent agent oc2 \(failed\)/);
}

{ // Defaults from Settings apply unless the job names its own; variant rides on the model with #.
  const { tools, spawned } = setup({ modelDefault: () => 'opencode/big-pickle', agentDefault: () => 'build' });
  await tools.delegate_opencode.execute({ task: 'with defaults' });
  assert.ok(spawned[0].args.includes('opencode/big-pickle'));
  assert.ok(spawned[0].args.includes('build'));
  await tools.delegate_opencode.execute({ task: 'override', model: 'anthropic/claude-x', variant: 'high', agent: 'plan' });
  const a2 = spawned[1].args;
  assert.ok(a2.includes('anthropic/claude-x#high'), 'variant appended to the model');
  assert.ok(a2.includes('plan'));
}

{ // Full run surface: files attach (validated), worktree/fork/thinking/archived flags, timeout bounds, mutual exclusions.
  const { tools, spawned } = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-files-'));
  const f1 = path.join(dir, 'notes.txt'); fs.writeFileSync(f1, 'hello');
  await assert.rejects(tools.delegate_opencode.execute({ task: 'x', files: ['C:\\nope-missing.txt'] }), /no file at/i);
  await assert.rejects(tools.delegate_opencode.execute({ task: 'x', session: 'ses_1', continueLast: true }), /not both/);
  await assert.rejects(tools.delegate_opencode.execute({ task: 'x', fork: true }), /fork needs a session/);
  await assert.rejects(tools.delegate_opencode.execute({ task: 'x', timeoutMin: 0 }), /between 1 and 120/);
  await tools.delegate_opencode.execute({ task: 'full surface', directory: dir, files: [f1], session: 'ses_1', fork: true, worktree: true, thinking: true, archived: true, timeoutMin: 30 });
  const a = spawned[0].args;
  for (const flag of ['--file', '--session', '--fork', '--thinking', '--archived']) assert.ok(a.includes(flag), flag + ' passed');
  assert.ok(a.some((x) => x.startsWith('--worktree=jarvis-')), 'named worktree created');
  assert.ok(a.includes(f1), 'attachment is the resolved path');
  fs.rmSync(dir, { recursive: true, force: true });
}

{ // Listings: models come back clipped; agents merge built-ins with config/project files.
  const { tools, spawned } = setup();
  const p = tools.parent_models.execute({});
  spawned[0].c.stdout.write('opencode/big-pickle\nopencode/muse-ember-1.1-free\n');
  spawned[0].c.emit('close', 0);
  assert.match(await p, /2 model\(s\).*opencode\/big-pickle/s);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-home-'));
  fs.mkdirSync(path.join(home, '.config', 'opencode', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'agent', 'reviewer.md'), 'x');
  const withHome = setup({ home });
  assert.match(await withHome.tools.parent_agents.execute({}), /reviewer/);
  assert.match(await withHome.tools.parent_agents.execute({}), /build/);
  fs.rmSync(home, { recursive: true, force: true });
}

{ // Panel surface: jobsPanel carries tail + age; clear only finished; followUp rides the job's session/dir/model.
  const { parent, tools, spawned } = setup();
  await tools.delegate_opencode.execute({ task: 'panel job', model: 'opencode/x' });
  const c1 = spawned[0].c;
  send(c1, { type: 'step_start', sessionID: 'ses_panel', part: { type: 'step-start' } });
  send(c1, { type: 'tool_use', sessionID: 'ses_panel', part: { type: 'tool', tool: 'bash' } });
  await tick();
  c1.emit('close', 0);
  await tick();
  const panel = parent.jobsPanel();
  assert.equal(panel.length, 1);
  assert.equal(panel[0].status, 'done');
  assert.ok(panel[0].ageSec >= 0);
  assert.ok(panel[0].tail.some((l) => l.includes('bash')));
  const j2 = await parent.followUp('oc1', 'and this too');
  assert.equal(j2.id, 'oc2');
  assert.ok(spawned[1].args.includes('--session'));
  assert.ok(spawned[1].args.includes('ses_panel'));
  assert.ok(spawned[1].args.includes('opencode/x'));
  assert.equal(parent.clearJob('oc2'), false, 'running jobs cannot be cleared');
  assert.equal(parent.clearJob('oc1'), true);
  assert.equal(parent.clearFinished(), 0, 'oc2 still running');
}

{ // Models cache + agent names from config dirs.
  const { parent, spawned } = setup();
  const p = parent.refreshModels();
  spawned[0].c.stdout.write('opencode/big-pickle\nanthropic/claude-x\n');
  spawned[0].c.emit('close', 0);
  assert.deepEqual(await p, ['opencode/big-pickle', 'anthropic/claude-x']);
  assert.deepEqual(parent.modelsCache(), ['opencode/big-pickle', 'anthropic/claude-x']);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-panel-home-'));
  fs.mkdirSync(path.join(home, '.config', 'opencode', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'agent', 'reviewer.md'), 'x');
  const withHome = setup({ home });
  assert.ok(withHome.parent.agentNames().includes('reviewer'));
  assert.ok(withHome.parent.agentNames().includes('build'));
  fs.rmSync(home, { recursive: true, force: true });
}

console.log('parent tests: passed');
