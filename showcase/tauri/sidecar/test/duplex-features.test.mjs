// Comprehensive unit + end-to-end Duplex integration tests for the pure app-level features:
// timers, snippets vault, undo stack, ambient privacy guard, live/duplex session meter, and duplex.mjs fixes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTimers, formatRemaining, parseDuration } from '../timers.mjs';
import { createSnippets, looksSecret } from '../snippets.mjs';
import { createUndo } from '../undo.mjs';
import { checkSensitiveWindow, createPrivacyGuard } from '../privacy.mjs';
import { createLiveMeter } from '../livemeter.mjs';
import { createDuplexLive } from '../duplex.mjs';
import { createLiveBrain, duplexDeclarations } from '../livebrain.mjs';
import { createLiveCall } from '../livecall.mjs';
import { createTools } from '../tools.mjs';
import { checkWrite } from '../safety.mjs';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, message, timeoutMs = 2500) => {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await tick(10);
  assert.ok(predicate(), message);
};
const pcm = (n = 640, v = 2200) => {
  const b = Buffer.alloc(n);
  for (let i = 0; i + 1 < n; i += 2) b.writeInt16LE(v, i);
  return b;
};

function fakeDuplexApi() {
  const created = [], conns = [], connectCalls = [];
  const api = async () => ({
    create: async (params) => {
      created.push(params);
      return { id: 'dup-' + created.length, status: 'idle' };
    },
    connect: async (id) => {
      connectCalls.push(id);
      const c = { id, sent: [], queue: [], waiter: null, _end: false, completeCalls: 0, cancelCalls: 0, detached: false };
      c.send = async (ev) => { c.sent.push(ev); };
      c.receive = async function* () {
        for (;;) {
          if (c.queue.length) { yield c.queue.shift(); continue; }
          if (c._end) return;
          await new Promise((r) => { c.waiter = r; });
        }
      };
      c.push = (ev) => { c.queue.push(ev); c.waiter?.(); c.waiter = null; };
      c.end = () => { c._end = true; c.waiter?.(); c.waiter = null; };
      c.complete = async () => { c.completeCalls++; };
      c.cancel = async () => { c.cancelCalls++; };
      c.detach = () => { c.detached = true; c.end(); };
      conns.push(c);
      return c;
    },
  });
  return { api, created, conns, connectCalls };
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-duplex-features-'));
try {
  // 1. Timers unit tests
  {
    assert.equal(parseDuration('5m'), 300_000);
    assert.equal(parseDuration('90s'), 90_000);
    assert.equal(parseDuration('1h 15m'), 4_500_000);
    assert.equal(parseDuration('2:30'), 150_000);
    assert.equal(parseDuration(45), 45_000);
    assert.equal(parseDuration('0s'), null);
    assert.equal(parseDuration('nonsense'), null);
    assert.equal(formatRemaining(95_000), '1m 35s');
    assert.equal(formatRemaining(3_900_000), '1h 05m');

    let clock = 1000;
    const fired = [];
    const file = path.join(tmp, 'timers.json');
    const t = createTimers({ file, onFire: (x) => fired.push(x), now: () => clock, tickMs: 0 });
    t.start();
    const created = t.set({ duration: '2m', label: 'Tea' });
    assert.equal(created.status, 'running');
    clock += 30_000;
    const paused = t.pause('tea');
    assert.equal(paused.status, 'paused');
    assert.equal(paused.remainingMs, 90_000);
    clock += 60_000;
    t.tick();
    assert.equal(fired.length, 0, 'paused timer never fires');
    const resumed = t.resume(created.id);
    assert.equal(resumed.status, 'running');
    const extended = t.extend(created.id, { seconds: 30 });
    assert.equal(extended.remainingMs, 120_000);
    const cancelled = t.cancel('Tea');
    assert.equal(t.list().length, 0);
    t.restore(cancelled);
    assert.equal(t.list().length, 1);
    clock += 120_001;
    t.tick();
    assert.equal(fired.length, 1);
    assert.equal(fired[0].label, 'Tea');
    assert.equal(t.list().length, 0);
    console.log('timers: ok');
  }

  // 2. Snippets unit tests + secret rejection
  {
    assert.equal(looksSecret('hello world'), false);
    assert.equal(looksSecret('sk-proj-1234567890abcdefghijklmnop'), true);
    assert.equal(looksSecret('AIzaSyD123456789012345678901234567890123'), true);
    assert.equal(looksSecret('ghp_123456789012345678901234567890'), true);
    assert.equal(looksSecret('-----BEGIN OPENSSH PRIVATE KEY-----'), true);
    assert.equal(looksSecret('api_key=supersecretvalue1234'), true);

    const file = path.join(tmp, 'snippets.json');
    const sn = createSnippets({ file });
    assert.throws(() => sn.save({ title: 'Key', text: 'sk-proj-1234567890abcdefghijklmnop' }), /secret/i);
    const { entry } = sn.save({ title: 'Intro email', text: 'Hi there, happy to connect this week.', tags: ['Email', 'work'] });
    assert.deepEqual(entry.tags, ['email', 'work']);
    const hits = sn.search('connect');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].title, 'Intro email');
    const removed = sn.forget('Intro email');
    assert.equal(sn.list().length, 0);
    sn.restore(removed);
    assert.equal(sn.list().length, 1);
    console.log('snippets: ok');
  }

  // 3. Undo stack unit tests (file overwrite, create delete, safety enforcement)
  {
    const home = path.join(tmp, 'home');
    const raw = path.join(home, 'Brain', '_raw');
    const f = path.join(home, 'note.txt');
    const createdF = path.join(home, 'new.txt');
    await fs.mkdir(raw, { recursive: true });
    await fs.writeFile(f, 'v1');
    const u = createUndo({ dir: path.join(tmp, 'undo'), checkWrite, home, getReadOnly: () => [raw] });
    await u.recordFileWrite({ filePath: f, existed: true, prevBuffer: Buffer.from('v1') });
    await fs.writeFile(f, 'v2');
    await fs.writeFile(createdF, 'temp');
    await u.recordFileWrite({ filePath: createdF, existed: false });
    assert.equal(u.list().length, 2);
    const r1 = await u.undo();
    assert.match(r1, /Removed newly created file/);
    await assert.rejects(() => fs.stat(createdF));
    const r2 = await u.undo();
    assert.match(r2, /Restored previous contents/);
    assert.equal(await fs.readFile(f, 'utf8'), 'v1');
    assert.equal(await u.recordFileWrite({ filePath: path.join(raw, 'a.md'), existed: true, prevBuffer: Buffer.from('x') }), null, '_raw never backed up');
    assert.equal(await u.recordFileWrite({ filePath: path.join(home, '.ssh', 'id_rsa'), existed: true, prevBuffer: Buffer.from('x') }), null, 'secret never backed up');
    console.log('undo: ok');
  }

  // 4. Privacy guard unit tests
  {
    assert.equal(checkSensitiveWindow({ app: '1Password', title: 'Vault' }).blocked, true);
    assert.equal(checkSensitiveWindow({ app: 'Chrome', title: 'Bank', url: 'https://www.chase.com/dashboard' }).blocked, true);
    assert.equal(checkSensitiveWindow({ app: 'Chrome', title: 'Dashboard', url: 'https://dashboard.stripe.com' }).blocked, false);
    assert.equal(checkSensitiveWindow({ app: 'Chrome', title: 'Dashboard', url: 'https://stripe.com/dashboard/payments' }).blocked, true);
    assert.equal(checkSensitiveWindow({ app: 'Jarvis', title: '1Password' }).blocked, false, 'Jarvis UI itself is never flagged');
    let enabled = true, extra = [];
    const pg = createPrivacyGuard({ getEnabled: () => enabled, setEnabled: (v) => { enabled = v; }, getExtra: () => extra, setExtra: (v) => { extra = v; } });
    pg.add('MyPayrollApp');
    assert.equal(pg.isSensitive({ app: 'MyPayrollApp', title: 'Home' }).blocked, true);
    pg.toggle(false);
    assert.equal(pg.isSensitive({ app: '1Password', title: 'Vault' }).blocked, false);
    pg.toggle(true);
    pg.remove('mypayrollapp');
    assert.equal(pg.isSensitive({ app: 'MyPayrollApp', title: 'Home' }).blocked, false);
    console.log('privacy: ok');
  }

  // 5. Live meter unit tests
  {
    let clock = 10_000;
    const m = createLiveMeter({ model: 'gemini-live-duplex-1', now: () => clock });
    m.noteAudioIn(Buffer.alloc(32_000)); // 1.0 s @ 16 kHz PCM16
    m.noteAudioOut(Buffer.alloc(96_000), 24000); // 2.0 s @ 24 kHz PCM16
    m.noteFrame();
    m.noteFrameSkipped();
    m.noteTurn();
    m.noteTool(true);
    m.noteTool(false);
    m.noteThought();
    m.noteReconnect();
    m.noteUsage({ total_tokens: 420 });
    clock += 5_500;
    const snap = m.snapshot();
    assert.equal(snap.elapsedSec, 5.5);
    assert.equal(snap.audioInSec, 1);
    assert.equal(snap.audioOutSec, 2);
    assert.equal(snap.framesSent, 1);
    assert.equal(snap.framesSkipped, 1);
    assert.equal(snap.turns, 1);
    assert.equal(snap.toolsOk, 1);
    assert.equal(snap.toolsErr, 1);
    assert.equal(snap.thoughts, 1);
    assert.equal(snap.reconnects, 1);
    assert.equal(snap.estTokensIn, 32 + 258);
    assert.equal(snap.estTokensOut, 64);
    assert.deepEqual(snap.serverUsage, { total_tokens: 420 });
    console.log('livemeter: ok');
  }

  // 6. Duplex transport fixes: speechLang, usage event, reconnecting resets audio id, clean stop
  {
    const f = fakeDuplexApi(), out = [];
    const d = createDuplexLive({
      api: f.api, emit: (e) => out.push(e), key: 'k', model: 'gemini-live-duplex-1',
      voice: 'Achernar', speechLang: 'en-GB',
    });
    await d.start();
    assert.deepEqual(f.created[0].generation_config.speech_config, [{ voice: 'Achernar', language: 'en-GB' }]);
    const c1 = f.conns[0];
    c1.push({ event_type: 'output.audio.append', data: pcm().toString('base64') });
    c1.push({ event_type: 'usage', usage: { input_tokens: 100, output_tokens: 50 } });
    c1.push({ event_type: 'interaction.requires_reconnection' });
    c1.end();
    await waitFor(() => f.conns.length === 2, 'duplex reconnected');
    f.conns[1].push({ event_type: 'output.audio.append', data: pcm().toString('base64') });
    await waitFor(() => out.filter((e) => e.type === 'audio').length === 2, 'audio resumed after reconnect');
    const a = out.filter((e) => e.type === 'audio');
    assert.notEqual(a[0].id, a[1].id, 'reconnect resets audio segment id');
    assert.ok(out.some((e) => e.type === 'usage' && e.usage.input_tokens === 100), 'usage event forwarded');
    assert.ok(out.some((e) => e.type === 'reconnecting' && e.attempt === 1), 'reconnecting event forwarded');
    d.stop();
    assert.equal(d.inProgress, false);
    console.log('duplex transport fixes: ok');
  }

  // 7. Full end-to-end Duplex test: createLiveCall + createLiveBrain(gemini-live-duplex-1) + real createTools
  //    (timer, snippet, undo, privacy_guard, write_file) over streamed steps + string JSON args + meter accounting!
  {
    const home = path.join(tmp, 'e2e-home');
    await fs.mkdir(home, { recursive: true });
    let clock = 50_000;
    const copied = [];
    const timers = createTimers({ file: path.join(tmp, 'e2e-timers.json'), now: () => clock, tickMs: 0 });
    const snippets = createSnippets({ file: path.join(tmp, 'e2e-snippets.json'), now: () => clock });
    const undo = createUndo({ dir: path.join(tmp, 'e2e-undo'), checkWrite, home });
    let privOn = true, privExtra = [];
    const privacy = createPrivacyGuard({ getEnabled: () => privOn, setEnabled: (v) => { privOn = v; }, getExtra: () => privExtra, setExtra: (v) => { privExtra = v; } });
    const { tools } = createTools({
      allowActions: () => true,
      skipAllow: () => true,
      ui: () => {},
      ask: async () => 'yes',
      openUrl: async () => {},
      onCommitments: () => {},
      showList: () => {},
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Bhugol',
      workdir: home,
      timers, snippets, undo, privacy,
      copyTextFn: async (text) => { copied.push(text); return true; },
    });

    const chosen = tools.filter((t) => ['timer', 'snippet', 'undo', 'privacy_guard'].includes(t.name));
    assert.equal(chosen.length, 4);
    const decls = duplexDeclarations(chosen);
    for (const d of decls) {
      assert.equal(d.type, 'function');
      assert.ok(d.description.length <= 240, `${d.name} description <= 240`);
      assert.ok(!JSON.stringify(d).includes('propertyNames'));
      assert.ok(!/"(oneOf|anyOf|allOf)"/.test(JSON.stringify(d)));
    }

    const f = fakeDuplexApi();
    const uiEvents = [], logs = [];
    const call = createLiveCall({
      makeBrain: async (emit) => createLiveBrain({
        emit,
        api: f.api,
        key: 'k',
        model: 'gemini-live-duplex-1',
        voice: 'Achernar',
        speechLang: 'en-GB',
        tools: chosen,
        duplexSystem: () => 'You are Jarvis.',
        log: (k, d) => logs.push([k, d]),
      }),
      ui: (m) => uiEvents.push(m),
      send: () => {},
      ask: async () => false,
      toClassic: () => {},
      log: (k, d) => logs.push([k, d]),
      now: () => clock,
    });

    await call.toggle();
    const c = f.conns[0];
    assert.equal(f.created[0].model, 'gemini-live-duplex-1');
    assert.deepEqual(f.created[0].tools.map((t) => t.name).sort(), ['privacy_guard', 'snippet', 'timer', 'undo']);

    // Feed real mic audio + frame + turn + usage + streamed/string tool calls
    call.pcm(pcm(3200));
    call.noteFrameSkipped();
    c.push({ event_type: 'output.transcript.start', source: 'user', transcript_id: 'u1' });
    c.push({ event_type: 'output.transcript.delta', transcript_id: 'u1', transcription_type: 'final', text: 'Jarvis set a timer and save a snippet.' });
    c.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });

    // Streamed step.start/step.delta/step.stop for timer
    c.push({ event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'tc-timer', name: 'timer', arguments: {} } });
    c.push({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '{"action":"set","duration":"3m",' } });
    c.push({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '"label":"Coffee"}' } });
    c.push({ event_type: 'step.stop', index: 0 });

    // Top-level function_call with string JSON args for snippet save + secret rejection
    c.push({ event_type: 'function_call', call_id: 'tc-sn-ok', name: 'snippet', arguments: '{"action":"save","title":"Greeting","text":"At your service."}' });
    c.push({ event_type: 'function_call', call_id: 'tc-sn-bad', name: 'snippet', arguments: '{"action":"save","title":"Token","text":"sk-proj-1234567890abcdefghijklmnop"}' });
    c.push({ event_type: 'function_call', call_id: 'tc-priv', name: 'privacy_guard', arguments: { action: 'add', entry: 'PayrollApp' } });
    c.push({ event_type: 'usage', usage: { total_tokens: 777 } });
    c.push({ event_type: 'output.audio.append', data: pcm(9600).toString('base64') });

    const fr = () => c.sent.filter((e) => e.event_type === 'function_result');
    await waitFor(() => fr().length === 4, 'all 4 Duplex function results sent');
    const byId = Object.fromEntries(fr().map((x) => [x.call_id, x]));
    assert.equal(byId['tc-timer'].is_error, false);
    assert.match(byId['tc-timer'].result, /Coffee for 3m/);
    assert.equal(byId['tc-sn-ok'].is_error, false);
    assert.match(byId['tc-sn-ok'].result, /Saved snippet/);
    assert.equal(byId['tc-sn-bad'].is_error, true);
    assert.match(byId['tc-sn-bad'].result, /secret/i);
    assert.equal(byId['tc-priv'].is_error, false);
    assert.match(byId['tc-priv'].result, /Added "payrollapp"/);

    // Copy snippet + undo snippet save over Duplex!
    c.push({ event_type: 'function_call', call_id: 'tc-copy', name: 'snippet', arguments: { action: 'copy', title: 'Greeting' } });
    await waitFor(() => fr().length === 5, 'copy result sent');
    assert.deepEqual(copied, ['At your service.']);
    c.push({ event_type: 'function_call', call_id: 'tc-undo', name: 'undo', arguments: { action: 'last' } });
    await waitFor(() => fr().length === 6, 'undo result sent');
    assert.equal(byId['tc-copy'] || fr().find((x) => x.call_id === 'tc-copy').is_error, false);
    assert.match(fr().find((x) => x.call_id === 'tc-undo').result, /Removed snippet "Greeting"/);
    assert.equal(snippets.list().length, 0);

    clock += 4_000;
    const snap = call.meter();
    assert.equal(snap.elapsedSec, 4);
    assert.ok(snap.audioInSec > 0);
    assert.ok(snap.audioOutSec > 0);
    assert.equal(snap.framesSkipped, 1);
    assert.equal(snap.turns, 1);
    assert.equal(snap.toolsOk, 5);
    assert.equal(snap.toolsErr, 1);
    assert.deepEqual(snap.serverUsage, { total_tokens: 777 });

    call.hangUp('tap');
    const endLog = logs.find(([k]) => k === 'live_end')?.[1];
    assert.ok(endLog?.meter, 'live_end logs meter snapshot');
    assert.equal(endLog.meter.toolsOk, 5);
    assert.equal(endLog.meter.toolsErr, 1);
    assert.ok(uiEvents.some((m) => m.kind === 'live' && m.meter), 'overlay receives meter updates');
    assert.equal(endLog.meter.model, 'gemini-live-duplex-1', 'meter records actual Duplex model');
    assert.equal(f.created[0].generation_config.thinking_level, 'medium', 'Duplex defaults to medium reasoning for reliable tool calls');
    const openLog = logs.find(([k]) => k === 'duplex_open')?.[1];
    assert.equal(openLog?.thinkingLevel, 'medium');
    assert.equal(openLog?.toolCount, 4);
    assert.ok(logs.some(([k, d]) => k === 'duplex_tool_call' && d.via === 'step.stop' && d.name === 'timer' && d.parseOk === true), 'logs streamed tool call');
    assert.ok(logs.some(([k, d]) => k === 'duplex_tool_result' && d.name === 'snippet' && d.isError === true), 'logs tool error result');
    console.log('duplex e2e features: ok');
  }

  // 8. Verify $schema stripping, explicit 'low' preservation, step.start alt fields (args/call_id), and duplex_unhandled dedupe
  {
    const f = fakeDuplexApi();
    const dlogs = [];
    const d = createDuplexLive({
      api: f.api, emit: () => {}, key: 'k', model: 'gemini-live-duplex-1',
      thinking: { level: 'low' },
      tools: [{ type: 'function', name: 'x', description: 'X.', parameters: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {} } }],
      log: (k, data) => dlogs.push([k, data]),
    });
    await d.start();
    assert.equal(f.created[0].generation_config.thinking_level, 'low', 'explicit low thinking level is preserved');
    const c = f.conns[0];
    c.push({ event_type: 'step.start', index: 7, step: { type: 'function_call', call_id: 'alt-1', name: 'x', args: '{"a":1}' } });
    c.push({ event_type: 'step.stop', index: 7, usage: { total_tokens: 11 } });
    c.push({ event_type: 'future.event', data: {} });
    c.push({ event_type: 'future.event', data: {} });
    await waitFor(() => dlogs.some(([k]) => k === 'duplex_tool_call'), 'alt step.start call emitted');
    const tc = dlogs.find(([k]) => k === 'duplex_tool_call')[1];
    assert.equal(tc.id, 'alt-1');
    assert.deepEqual(tc.argKeys, ['a']);
    assert.equal(dlogs.filter(([k]) => k === 'duplex_unhandled').length, 1, 'unhandled events logged once per type');
    d.stop();
    const { stripPropNames, duplexToolList, DUPLEX_GUIDANCE } = await import('../livebrain.mjs');
    assert.equal(stripPropNames({ $schema: 'x', propertyNames: {}, type: 'object' }).$schema, undefined);
    const sampleNames = ['open', 'read_window', 'act_in_app', 'take_screenshot', 'web_search', 'list_flows', 'list_moments', 'timer', 'snippet', 'undo', 'run_command', 'self_status', 'self_configure', 'draw', 'create_extension', 'show_custom_ui', 'delegate_opencode', 'hermes_status', 'add_connection'];
    const filtered = duplexToolList(sampleNames.map((name) => ({ name }))).map((t) => t.name);
    for (const keep of ['open', 'read_window', 'act_in_app', 'take_screenshot', 'web_search', 'list_flows', 'list_moments', 'timer', 'snippet', 'undo', 'run_command', 'self_status', 'self_configure']) {
      assert.ok(filtered.includes(keep), `duplexToolList keeps ${keep}`);
      if (keep !== 'run_command' && keep !== 'self_status' && keep !== 'self_configure') assert.ok(DUPLEX_GUIDANCE.includes(keep), `DUPLEX_GUIDANCE references ${keep}`);
    }
    for (const drop of ['draw', 'create_extension', 'show_custom_ui', 'delegate_opencode', 'hermes_status', 'add_connection']) {
      assert.ok(!filtered.includes(drop), `duplexToolList skips ${drop}`);
    }
    const longDesc = duplexDeclarations([{ name: 'open', description: 'Open an app or site. '.repeat(20), parameters: { type: 'object', properties: {} } }], (t) => t.parameters)[0].description;
    assert.ok(longDesc.length <= 140 && longDesc.endsWith('…'), 'Duplex descriptions capped at 140 chars');
    console.log('duplex diagnostics & alt schema: ok');
  }
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}
console.log('duplex-features: all passed');
