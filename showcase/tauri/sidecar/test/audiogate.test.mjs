// The mic gate (audiogate.mjs): room noise and Jarvis's own speaker bleed are silenced; a real voice passes.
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
  assert.ok(isSilence(g.push(tone(0.002), { at: 1000 })), 'near-silence is replaced with silence');
  assert.equal(g.push(tone(0.2), { at: 1020 }), tone(0.2), 'a clear voice passes through untouched');
}

{ // While she speaks, her measured echo is the bar: bleed at her playback level is silenced and the gate learns
// the real coupling, while a voice clearly louder than the bleed cuts through.
  const g = createAudioGate();
  let at = 1000;
  for (let i = 0; i < 20; i++, at += 20) {
    g.notePlayback(0.25, at); // her voice streaming chunk by chunk
    assert.ok(isSilence(g.push(tone(0.1), { speaking: true, at: at + 20 })), 'bleed (0.1 vs 0.25 playback) is gated while learning');
  }
  assert.ok(g.gain > 0.35 && g.gain < 0.5, `learned echo gain ~0.4, got ${g.gain}`);
  assert.ok(isSilence(g.push(tone(0.1), { speaking: true, at })), 'same bleed stays gated once learned');
  assert.equal(g.push(tone(0.25), { speaking: true, at: at + 20 }), tone(0.25), 'a voice well above the bleed passes untouched');
}

{ // A louder echo than the starting guess is still learned and gated (speakers turned up).
  const g = createAudioGate();
  let at = 1000;
  let allGated = true;
  for (let i = 0; i < 30; i++, at += 20) {
    g.notePlayback(0.25, at);
    allGated &&= isSilence(g.push(tone(0.45), { speaking: true, at: at + 20 }));
  }
  assert.ok(allGated, 'echo at 1.8x playback never slips through');
  assert.ok(g.gain > 1.5, 'the gained coupling rose toward 1.8');
}

{ // Headphones (almost no bleed): her playback teaches the gate a tiny coupling, so a quiet voice still cuts in.
  const g = createAudioGate();
  let at = 1000;
  for (let i = 0; i < 10; i++, at += 20) {
    g.notePlayback(0.25, at);
    assert.ok(isSilence(g.push(tone(0.003), { speaking: true, at: at + 20 })), 'faint bleed is gated');
  }
  assert.ok(g.gain < 0.05, `coupling learned down near zero, got ${g.gain}`);
  g.notePlayback(0.25, at);
  assert.equal(g.push(tone(0.05), { speaking: true, at: at + 20 }), tone(0.05), 'quiet voice on headphones passes');
}

{ // The noise floor learns steady low ambience and eventually gates that level out.
  const g = createAudioGate();
  let last;
  for (let i = 0; i < 300; i++) last = g.push(tone(0.006), { at: 1000 + i * 20 });
  assert.ok(isSilence(last), 'steady 0.006 ambience is gated after learning');
  assert.ok(g.floor > 0.004, 'the floor rose toward the ambience');
}

{ // Playback stopping clears the reference and resets the coupling for the next reply, and stale chunks expire.
  const g = createAudioGate();
  g.notePlayback(0.25, 1000);
  for (let i = 0; i < 5; i++) g.push(tone(0.1), { speaking: true, at: 1020 + i * 20 });
  g.stopPlayback();
  assert.equal(g.push(tone(0.05), { speaking: true, at: 1200 }), tone(0.05), 'no stale echo bar after stop');
  g.notePlayback(0.25, 2000);
  assert.equal(g.push(tone(0.05), { speaking: true, at: 2600 }), tone(0.05), 'a playback chunk older than the window does not gate the mic');
}

{ // The noise-gate strength changes live: 50 is balanced, 100 gates harder, 0 turns the gate off.
  const g = createAudioGate();
  assert.equal(g.level, 50);
  for (let i = 0; i < 300; i++) g.push(tone(0.006), { at: 1000 + i * 20 });
  assert.equal(g.push(tone(0.01), { at: 8000 }), tone(0.01), '0.01 passes at the default level');
  g.setLevel(100);
  assert.equal(g.level, 100);
  assert.ok(isSilence(g.push(tone(0.01), { at: 8020 })), 'the same sound is gated at 100');
  g.setLevel(0);
  assert.equal(g.push(tone(0.001), { at: 8040 }), tone(0.001), 'level 0 passes even near-silence');
  g.setLevel(140); assert.equal(g.level, 100, 'levels clamp to 0-100');
  g.setLevel(-3); assert.equal(g.level, 0);
}

{ // Stronger levels widen the echo bar while she speaks; 0 lets even her echo through untouched.
  const quietEcho = createAudioGate(); quietEcho.notePlayback(0.25, 1000);
  assert.equal(quietEcho.push(tone(0.58), { speaking: true, at: 1020 }), tone(0.58), '0.58 clears the echo bar at 50');
  const strong = createAudioGate({ level: 100 }); strong.notePlayback(0.25, 1000);
  assert.ok(isSilence(strong.push(tone(0.58), { speaking: true, at: 1020 })), '0.58 is gated at 100');
  const off = createAudioGate({ level: 0 }); off.notePlayback(0.25, 1000);
  assert.equal(off.push(tone(0.2), { speaking: true, at: 1020 }), tone(0.2), 'gate off passes her echo too');
}

console.log('audiogate tests: passed');
