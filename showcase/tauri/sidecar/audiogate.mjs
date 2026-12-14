// Mic gating for a Live call: your voice passes, room noise and Jarvis's own speaker output do not.
// While she is speaking, a frame only passes if it is clearly louder than her recent output level (the echo
// envelope fed by notePlayback) — speaker bleed sits near that envelope, a person cutting in is well above it.
// While she is silent, an adaptive noise floor learned from quiet frames gates out steady room noise (fans,
// traffic) instead of letting it trigger turns. Gated frames become silence of the same length, so timing,
// stats and the call's own cut-in detection all see the gated signal. This is a gate, not a full adaptive
// echo canceller (that needs the playback signal in the capture path): it needs no reference signal, works at
// the frame layer both call paths already share, and fails safe — loud human voice always passes.
const toBuf = (data) => (typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data));
const rmsOf = (data) => {
  const b = toBuf(data), n = Math.floor(b.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) { const x = b.readInt16LE(i * 2) / 0x7fff; sum += x * x; }
  return Math.sqrt(sum / n);
};
const silenceLike = (data) => Buffer.alloc(toBuf(data).length).toString('base64');

export function createAudioGate({ floor0 = 0.0015 } = {}) {
  let floor = floor0, echo = 0;
  return {
    get floor() { return floor; },
    get echo() { return echo; },
    notePlayback(rms) { if (Number.isFinite(rms)) echo = Math.max(rms, echo * 0.92); },
    push(data, { speaking = false } = {}) {
      const rms = rmsOf(data);
      if (speaking) return rms < Math.max(0.045, echo * 1.9) ? silenceLike(data) : data;
      // Learn first (even gated frames are the ambience), then gate against the learned floor.
      if (rms < floor * 1.5) floor += (rms - floor) * 0.02;
      else if (rms < 0.02) floor += (rms - floor) * 0.005;
      return rms < Math.max(0.0025, floor * 1.4) ? silenceLike(data) : data;
    },
  };
}
