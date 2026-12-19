// Mute/hold in a Live call: saying "mute" or "hold" keeps Jarvis silent across turns (no audio, no tools)
// until addressed by name again ("Jarvis") — handled by Gemini Live's own instruction following plus a
// local transcript guard, with no extra TTS or voice detection.
import assert from 'node:assert/strict';
import { isMuteDirective, isUnholdDirective, isSilenceDirective } from '../nospeech.mjs';
import { createLiveCall } from '../livecall.mjs';
import { createLiveBrain } from '../livebrain.mjs';

// --- directive wording ---
for (const t of ['mute', 'Mute.', 'please mute', 'Jarvis, mute', 'Hey Jarvis, hold', 'hold', 'hold on', 'go on hold', 'put yourself on hold', 'please hold']) assert.ok(isMuteDirective(t), `mute/hold: ${t}`);
for (const t of ['unmute', 'unhold', 'hold the door', 'muted colors', 'what did you say', '']) assert.ok(!isMuteDirective(t), `not a hold: ${t}`);
for (const t of ['Jarvis', 'hey jarvis, hello', 'Jarvis what is the weather', 'unmute', 'unhold']) assert.ok(isUnholdDirective(t), `release: ${t}`);
for (const t of ['hello there', 'what is your name', '']) assert.ok(!isUnholdDirective(t), `no release: ${t}`);
// The one-turn silence directives still work and do not hold.
assert.ok(isSilenceDirective('be quiet'));
assert.ok(!isMuteDirective('be quiet'));
for (const t of ['stop talking', 'Jarvis, stop talking.', 'please stop speaking', "don't talk", 'do not answer', 'shut up']) assert.ok(isSilenceDirective(t), `silence: ${t}`);
for (const t of ['stop the music', 'talk to me about cats', 'what did you say']) assert.ok(!isSilenceDirective(t), `not silence: ${t}`);

// --- the call: held drops her audio, "Jarvis" brings her back ---
const fakeTransport = () => {
  const calls = [];
  const connect = async (params) => {
    const sent = [];
    const s = {
      params, sent, closed: false,
      sendRealtimeInput: (m) => sent.push({ realtime: m }),
      sendClientContent: (m) => sent.push({ content: m }),
      sendToolResponse: (m) => sent.push({ tool: m }),
      close: () => { s.closed = true; },
      server: (msg) => params.callbacks.onmessage(msg),
      drop: (code = 1000, reason = '') => params.callbacks.onclose?.({ code, reason }),
    };
    calls.push(s);
    return s;
  };
  return { connect, calls };
};
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const audio = (data) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data } }] } } });
const userSays = (text, done = true) => ({ serverContent: { inputTranscription: { text }, ...(done ? { turnComplete: true } : {}) } });

{
  const t = fakeTransport(), uis = [];
  const call = createLiveCall({
    makeBrain: async (emit) => createLiveBrain({ emit, connect: t.connect, key: 'k', tools: [], system: () => 'You are Jarvis.' }),
    ui: (m) => uis.push(m), send: () => {}, ask: async () => null, toClassic: () => {}, hangUpHint: 'tap to hang up',
  });
  await call.toggle();
  await until(() => t.calls.length === 1);
  const s = t.calls[0];
  const speechPlays = () => uis.filter((m) => m.kind === 'speech' && m.pcm).length;

  // She answers normally first.
  s.server(audio('AQID'));
  assert.equal(speechPlays(), 1, 'audio plays before mute');

  // "mute": from now on, her audio is dropped.
  s.server(userSays('mute'));
  s.server(audio('BAUG'));
  assert.equal(speechPlays(), 1, 'held: her audio is not played');
  assert.ok(uis.some((m) => m.kind === 'speech' && m.stop), 'mute stops any current playback');
  assert.ok(uis.some((m) => /Held/.test(m.hint ?? '')), 'the listening bubble says held, without speaking');

  // A new turn while held: still silent (the hold persists across turns).
  s.server({ serverContent: { inputTranscription: { text: 'are you there?' } } });
  s.server(audio('BwgJ'));
  assert.equal(speechPlays(), 1, 'still held on the next turn');

  // Saying Jarvis brings her back.
  s.server(userSays('Jarvis, are you there?'));
  s.server(audio('CQkJ'));
  assert.equal(speechPlays(), 2, 'addressed by name: she speaks again');

  call.hangUp('tap');
}

{ // The button path shares the same state machine: panel button + tray item toggle via setHeld.
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const rd = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
  const side = rd('../sidekick.mjs'), panel = rd('../../../panel/panel.js'), call = rd('../livecall.mjs');
  assert.match(call, /setHeld: \(on\) => applyHeld\(on\)/, 'the call exposes the shared held toggle');
  assert.match(side, /id === 'livemute'/, 'panel/tray mute action');
  assert.match(side, /'Mute Jarvis'/, 'tray menu item');
  assert.match(panel, /act\('livemute'\)/, 'panel mute button');
  assert.match(panel, /liveHeld/, 'panel button reflects held state');
}

console.log('mute/hold tests: passed');
