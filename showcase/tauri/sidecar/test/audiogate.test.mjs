// The mic gate (audiogate.mjs): room noise and Jarvis's own speaker output are silenced; a real voice passes.
// Frames are constant-amplitude tones, so their RMS is the amplitude. Run: npm test
import assert from 'node:assert/strict';
import { createAudioGate } from '../audiogate.mjs';

const tone = (amp, ms = 100) => {
  const n = Math.round(16 * ms), b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * 0x7fff), i * 2);
  return b.toString('base64');
};
const isSilence = (data) => Buffer.from(data, 'base64').every((x) => x === 0);

{ // Quiet room noise is gated out; a normal voice passes unchanged.
  const g = createAudioGate();
  assert.ok(isSilence(g.push(tone(0.002), {})), 'near-silence is replaced with silence');
  assert.equal(g.push(tone(0.2), {}), tone(0.2), 'a clear voice passes through untouched');
}

{ // While she speaks, her own output level is the bar: bleed at her level is silenced, a louder person passes.
  const g = createAudioGate();
  g.notePlayback(0.25);
  assert.ok(isSilence(g.push(tone(0.25), { speaking: true })), 'speaker bleed at her level is gated');
  assert.ok(isSilence(g.push(tone(0.1), { speaking: true })), 'quieter bleed is gated');
  assert.equal(g.push(tone(0.6), { speaking: true }), tone(0.6), 'a genuinely louder voice cuts through');
  assert.equal(g.push(tone(0.6), {}), tone(0.6), 'the same voice passes when she is silent too');
}

{ // The noise floor learns steady low ambience and eventually gates that level out.
  const g = createAudioGate();
  let last;
  for (let i = 0; i < 300; i++) last = g.push(tone(0.006), {});
  assert.ok(isSilence(last), 'steady 0.006 ambience is gated after learning');
  assert.ok(g.floor > 0.004, 'the floor rose toward the ambience');
}

console.log('audiogate tests: passed');
