// Gemini Live Duplex 1 transport (duplex.mjs): Live Interactions create/connect, keepalive silence, transcript
// captions, continuous audio turned into cut-in-safe segments, tool calls answered with function_result, errors,
// reconnection and a clean stop. A fake api stands in for the SDK. Run: npm test
import assert from 'node:assert/strict';
import { createDuplexLive, duplexApi, DUPLEX_CONNECT_TIMEOUT_MS, DUPLEX_CREATE_TIMEOUT_MS, DUPLEX_KEEPALIVE_MS, DUPLEX_SILENCE_BYTES } from '../duplex.mjs';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate, message, timeoutMs = 2500) => {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await tick(10);
  assert.ok(predicate(), message);
};
const fakeApi = ({ createError = null } = {}) => {
  const created = [], conns = [], connectCalls = [];
  let failed = false;
  const api = async () => ({
    create: async (params) => {
      if (createError && !failed) { failed = true; throw createError; }
      created.push(params);
      return { id: 'int-' + created.length, status: 'idle' };
    },
    connect: async (id) => {
      connectCalls.push(id);
      const c = { id, sent: [], queue: [], waiter: null, _end: false, completeCalls: 0, cancelCalls: 0, detached: false };
      c.send = async (ev) => { c.sent.push(ev); };
      c.receive = async function* () { for (;;) { if (c.queue.length) { yield c.queue.shift(); continue; } if (c._end) return; await new Promise((r) => { c.waiter = r; }); } };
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
};
const pcm = (n = 640, v = 2000) => { const b = Buffer.alloc(n); for (let i = 0; i + 1 < n; i += 2) b.writeInt16LE(v, i); return b; };
const NON_SILENT_B64 = pcm().toString('base64');
const SILENT_B64 = Buffer.alloc(DUPLEX_SILENCE_BYTES).toString('base64');

{ // Create + connect: store false, Duplex generation config, function tools; keepalive silence flows without mic audio.
  const f = fakeApi(), out = [];
  const live = createDuplexLive({
    api: f.api, emit: (e) => out.push(e), key: () => 'k', model: 'gemini-live-duplex-1', voice: 'Achernar',
    systemInstruction: () => 'You are Jarvis.',
    tools: () => [{ type: 'function', name: 'get_time', description: 'Time.', parameters: { type: 'object', properties: {} } }],
    thinking: { level: 'high' },
  });
  await live.start();
  assert.equal(f.created.length, 1);
  const p = f.created[0];
  assert.equal(p.model, 'gemini-live-duplex-1');
  assert.equal(p.store, false);
  assert.equal(p.system_instruction, 'You are Jarvis.');
  assert.equal(p.tools[0].name, 'get_time');
  assert.deepEqual(p.generation_config, { thinking_level: 'high', speech_config: [{ voice: 'Achernar', language: 'en-US' }], audio_config: { input_stream: 'audio/pcm;rate=16000' } });
  assert.deepEqual(f.connectCalls, ['int-1']);
  assert.deepEqual(out.filter((e) => e.type === 'state').map((e) => e.state), ['connecting', 'listening']);
  const c = f.conns[0];
  await waitFor(() => c.sent.some((e) => e.event_type === 'input.audio.append'), 'keepalive silence is sent with no mic audio');
  assert.equal(c.sent.find((e) => e.event_type === 'input.audio.append').data, SILENT_B64);
  assert.ok(DUPLEX_KEEPALIVE_MS >= 100 && DUPLEX_KEEPALIVE_MS <= 500, 'keepalive pace inside the 100-500 ms window');
  live.pushAudio(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(c.sent[c.sent.length - 1], { event_type: 'input.audio.append', data: Buffer.from([1, 2, 3, 4]).toString('base64') });
  live.endAudioStream(); live.pushNote('ignored');
  await tick(10);
  assert.ok(!c.sent.some((e) => e.event_type === 'input.audio.stop' || e.event_type === 'input'), 'no input.audio.stop or text on Duplex');
  live.stop();
}

{ // Minimal/absent thinking becomes Medium; a rejected voice retries once without a voice (the Duplex default); no key fails cleanly.
  const f = fakeApi({ createError: Object.assign(new Error('400 INVALID_ARGUMENT: unsupported voice'), {}) });
  const live = createDuplexLive({ api: f.api, emit: () => {}, key: 'k', voice: 'BadVoice', thinking: null });
  await live.start();
  assert.equal(f.created.length, 1, 'retried once without the voice');
  assert.equal(f.created[0].generation_config.thinking_level, 'medium', 'Duplex rejects minimal: use its documented Medium default for tool reasoning');
  assert.equal(f.created[0].generation_config.speech_config, undefined);
  live.stop();
  const out = [];
  const noKey = createDuplexLive({ api: f.api, emit: (e) => out.push(e), key: null });
  await noKey.start();
  assert.equal(out.find((e) => e.type === 'error')?.reason, 'key');
}

{ // Gemini Live 1 shares this Live Interactions transport but takes Minimal reasoning (absent/minimal -> minimal).
  const f = fakeApi();
  const live = createDuplexLive({ api: f.api, emit: () => {}, key: 'k', model: 'gemini-live-1', thinking: null });
  await live.start();
  assert.equal(f.created[0].model, 'gemini-live-1');
  assert.equal(f.created[0].generation_config.thinking_level, 'minimal', 'absent thinking defaults to Minimal for Gemini Live 1');
  live.stop();
  const f2 = fakeApi();
  const live2 = createDuplexLive({ api: f2.api, emit: () => {}, key: 'k', model: 'gemini-live-1', thinking: { level: 'low' } });
  await live2.start();
  assert.equal(f2.created[0].generation_config.thinking_level, 'low', 'an explicit level is sent as is');
  live2.stop();
}

{ // Transcripts become captions, silent output chunks are dropped, spoken segments get ids and end with audioEnd.
  const f = fakeApi(), out = [];
  const live = createDuplexLive({ api: f.api, emit: (e) => out.push(e), key: 'k' });
  await live.start();
  const c = f.conns[0];
  c.push({ event_type: 'output.audio.start', stream_id: 'out_0', mime_type: 'audio/pcm;rate=24000' });
  c.push({ event_type: 'output.audio.append', stream_id: 'out_0', data: Buffer.alloc(960).toString('base64') });
  c.push({ event_type: 'output.transcript.start', source: 'user', transcript_id: 'tr_0' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', transcription_type: 'interim', text: ' Wh' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', transcription_type: 'final', text: ' What' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', transcription_type: 'final', text: ' time' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'tr_0' });
  await waitFor(() => out.some((e) => e.type === 'caption' && e.who === 'user' && e.done), 'user caption done');
  assert.equal(out.filter((e) => e.type === 'turn').length, 1, 'a user transcript starts a turn');
  assert.ok(out.some((e) => e.type === 'caption' && e.who === 'user' && e.interim && e.text === ' Wh'));
  assert.deepEqual(out.filter((e) => e.type === 'caption' && e.who === 'user' && e.done).map((e) => e.text), [' What time']);
  assert.equal(out.filter((e) => e.type === 'audio').length, 0, 'silent output chunks are not played');
  // Her turn: real audio starts a segment, transcript start rotates the segment id, transcript stop ends both.
  c.push({ event_type: 'output.audio.append', stream_id: 'out_0', data: NON_SILENT_B64 });
  c.push({ event_type: 'output.transcript.start', source: 'model', transcript_id: 'tr_1' });
  c.push({ event_type: 'output.audio.append', stream_id: 'out_0', data: NON_SILENT_B64 });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'tr_1', transcription_type: 'final', text: ' It is' });
  c.push({ event_type: 'output.transcript.delta', transcript_id: 'tr_1', transcription_type: 'final', text: ' noon.' });
  c.push({ event_type: 'output.transcript.stop', transcript_id: 'tr_1' });
  await waitFor(() => out.some((e) => e.type === 'audioEnd'), 'audioEnd at the spoken turn end');
  const audios = out.filter((e) => e.type === 'audio');
  assert.equal(audios.length, 2);
  assert.equal(audios[0].rate, 24000);
  assert.notEqual(audios[0].id, audios[1].id, 'a new spoken segment gets a fresh audio id (cut-in safe)');
  const end = out.find((e) => e.type === 'audioEnd');
  assert.equal(end.id, audios[1].id);
  const jarvisCaptions = out.filter((e) => e.type === 'caption' && e.who === 'jarvis');
  assert.deepEqual(jarvisCaptions.map((e) => [e.text, e.done]), [[' It is', false], [' It is noon.', false], [' It is noon.', true]]);
  c.push({ event_type: 'function_call', call_id: 'fc-1', name: 'get_time', arguments: { zone: 'local' } });
  await waitFor(() => out.some((e) => e.type === 'toolCall'), 'tool call raised');
  assert.deepEqual(out.find((e) => e.type === 'toolCall').calls, [{ id: 'fc-1', name: 'get_time', args: { zone: 'local' } }]);
  assert.equal(live.state, 'thinking');
  live.respond([{ id: 'fc-1', name: 'get_time', response: { output: '12:34' } }, { id: 'fc-2', name: 'bad', response: { error: 'nope' } }]);
  await waitFor(() => c.sent.filter((e) => e.event_type === 'function_result').length === 2, 'function results sent');
  const frs = c.sent.filter((e) => e.event_type === 'function_result');
  assert.deepEqual(frs[0], { event_type: 'function_result', call_id: 'fc-1', name: 'get_time', is_error: false, result: '12:34' });
  assert.deepEqual(frs[1], { event_type: 'function_result', call_id: 'fc-2', name: 'bad', is_error: true, result: 'nope' });
  // camera/screen frame + interruption + tools refresh
  live.pushImage(Buffer.from('jpg'), 'image/jpeg');
  const frame = c.sent.find((e) => e.event_type === 'input.video.append');
  assert.deepEqual(frame, { event_type: 'input.video.append', mime_type: 'image/jpeg', data: Buffer.from('jpg').toString('base64') });
  c.push({ event_type: 'output.interrupted' });
  await waitFor(() => out.some((e) => e.type === 'interrupted'), 'interruption forwarded');
  c.push({ event_type: 'interaction.status_update', status: 'in_progress' });
  c.push({ event_type: 'interaction.status_update', status: 'idle' });
  await waitFor(() => live.inProgress === false && live.state === 'listening', 'status updates drive inProgress/state');
  live.refreshContext(); // unchanged tools: nothing sent
  await tick(20);
  assert.ok(!c.sent.some((e) => e.event_type === 'interaction.update'));
  live.stop();
}

{ // Server errors map to the Live error reasons; a natural completion ends the call as dropped; reconnect reattaches to the same interaction.
  const f = fakeApi(), out = [];
  const live = createDuplexLive({ api: f.api, emit: (e) => out.push(e), key: 'k' });
  await live.start();
  const c = f.conns[0];
  c.push({ event_type: 'error', error: { message: 'RESOURCE_EXHAUSTED: quota exceeded' } });
  await waitFor(() => out.some((e) => e.type === 'error'), 'error mapped');
  assert.equal(out.find((e) => e.type === 'error').reason, 'quota');
  assert.equal(live.state, 'closed');
  assert.equal(c.cancelCalls, 1);

  const f2 = fakeApi(), out2 = [];
  const live2 = createDuplexLive({ api: f2.api, emit: (e) => out2.push(e), key: 'k' });
  await live2.start();
  const c1 = f2.conns[0];
  c1.push({ event_type: 'interaction.requires_reconnection' });
  c1.end();
  await waitFor(() => f2.conns.length === 2, 'reconnected after requires_reconnection', 3000);
  assert.deepEqual(f2.connectCalls, ['int-1', 'int-1'], 'same interaction id, no new create');
  assert.equal(f2.created.length, 1);
  assert.ok(!out2.some((e) => e.type === 'error'));
  f2.conns[1].push({ event_type: 'output.transcript.start', source: 'user', transcript_id: 'tr_9' });
  await waitFor(() => out2.some((e) => e.type === 'turn'), 'events flow on the new socket');
  live2.stop();
  await waitFor(() => f2.conns[1].detached, 'stop asks complete then detaches', 1500);
  assert.equal(f2.conns[1].completeCalls, 1);
  assert.ok(!out2.some((e) => e.type === 'error'), 'our own stop is not an error');

  const f3 = fakeApi(), out3 = [];
  const live3 = createDuplexLive({ api: f3.api, emit: (e) => out3.push(e), key: 'k' });
  await live3.start();
  f3.conns[0].push({ event_type: 'interaction.completed' });
  await waitFor(() => out3.some((e) => e.type === 'error'), 'natural completion reported');
  assert.equal(out3.find((e) => e.type === 'error').reason, 'dropped');
  live.stop(); live2.stop(); live3.stop();
}

{ // The SDK wrapper turns off default retries on create (a 429 used to sit ~30 s before surfacing) and bounds both steps.
  const calls = [];
  const fakeLoad = async () => ({
    GoogleGenAI: class {
      constructor(opts) { this.opts = opts; this.interactions = {
        create: async (...args) => { calls.push(['create', ...args]); return { id: 'i1' }; },
        connect: async (...args) => { calls.push(['connect', ...args]); return { detach() {} }; },
      }; }
    },
  });
  const api = await duplexApi('key', fakeLoad);
  await api.create({ model: 'gemini-live-duplex-1' });
  await api.connect('i1');
  assert.equal(calls[0][0], 'create');
  assert.equal(calls[0][1].api_version, 'v1beta');
  assert.deepEqual(calls[0][2], { retries: { strategy: 'none' }, timeout_ms: DUPLEX_CREATE_TIMEOUT_MS }, 'create opts out of SDK retries and has a deadline');
  assert.equal(calls[1][0], 'connect');
  assert.deepEqual(calls[1][2], { transport: 'websocket', api_version: 'v1beta' });
  assert.deepEqual(calls[1][3], { timeout_ms: DUPLEX_CONNECT_TIMEOUT_MS }, 'connect has a deadline');
}

{ // Streamed function calls: step.start/arguments_delta/step.stop, complete arguments on step.start, string
  // arguments on a top-level function_call, requires_action flush and dedupe by call id.
  const f = fakeApi(), out = [];
  const live = createDuplexLive({ api: f.api, emit: (e) => out.push(e), key: 'k' });
  await live.start();
  const c = f.conns[0];
  const calls = () => out.filter((e) => e.type === 'toolCall').flatMap((e) => e.calls);
  c.push({ event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'fc-s1', name: 'open', arguments: {} } });
  c.push({ event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'fc-s2', name: 'web_search', arguments: { query: 'notes' } } });
  c.push({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '{"target":' } });
  c.push({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '"Notepad"}' } });
  await tick(10);
  assert.equal(calls().length, 0, 'no call until the step completes');
  c.push({ event_type: 'step.stop', index: 0 });
  c.push({ event_type: 'step.stop', index: 1 });
  await waitFor(() => calls().length === 2, 'both streamed calls raised');
  assert.deepEqual(calls(), [
    { id: 'fc-s1', name: 'open', args: { target: 'Notepad' } },
    { id: 'fc-s2', name: 'web_search', args: { query: 'notes' } },
  ]);
  // A duplicate top-level function_call for an already emitted id is ignored; a new one with string arguments parses.
  c.push({ event_type: 'function_call', call_id: 'fc-s1', name: 'open', arguments: { target: 'Dup' } });
  c.push({ event_type: 'function_call', call_id: 'fc-3', name: 'web_search', arguments: '{"query":"x"}' });
  await waitFor(() => calls().length === 3, 'string arguments parsed');
  assert.deepEqual(calls().map((x) => x.id), ['fc-s1', 'fc-s2', 'fc-3'], 'duplicate call id dropped');
  assert.deepEqual(calls()[2].args, { query: 'x' });
  // requires_action releases a buffered call without a step.stop and does not report IDLE while waiting on the tool.
  c.push({ event_type: 'interaction.status_update', status: 'in_progress' });
  c.push({ event_type: 'step.start', index: 2, step: { type: 'function_call', id: 'fc-4', name: 'open', arguments: { target: 'X' } } });
  c.push({ event_type: 'interaction.status_update', status: 'requires_action' });
  await waitFor(() => calls().length === 4, 'requires_action flushes a pending call');
  assert.equal(calls()[3].id, 'fc-4');
  assert.equal(calls()[3].name, 'open');
  assert.equal(live.inProgress, true, 'requires_action keeps the interaction active');
  assert.ok(!out.some((e) => e.type === 'interactionStatus' && e.status === 'IDLE'), 'never reported IDLE while waiting for a tool');
  live.stop();
}

console.log('duplex: ok');
