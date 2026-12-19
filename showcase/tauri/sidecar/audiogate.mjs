// Mic gating for a Live call: your voice passes, room noise and Jarvis's own speaker output do not.
// While she is speaking, a frame only passes if it is clearly louder than her measured echo, not louder than her
// digital output: the gate learns how much of her playback (fed by notePlayback with each voice chunk's RMS and
// arrival time) actually bleeds into this mic and speaker setup, so headphones (almost no bleed) pass a quiet voice
// easily while open speakers need a voice clearly above the bleed. A frame that looks like echo is replaced with
// silence of the same length, so Gemini never hears her own voice and the local cut-in only counts real speech.
// While she is silent, an adaptive noise floor learned from quiet frames gates steady room noise (fans, traffic).
// This is an adaptive echo gate, not a full acoustic echo canceller (that needs the playback reference in the
// capture path); it fails safe: loud human voice always passes, and the coupling re-learns on every reply.
const toBuf = (data) => (typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data));
const rmsOf = (data) => {
  const b = toBuf(data), n = Math.floor(b.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) { const x = b.readInt16LE(i * 2) / 0x7fff; sum += x * x; }
  return Math.sqrt(sum / n);
};
const silenceLike = (data) => Buffer.alloc(toBuf(data).length).toString('base64');

export const GATE = {
  // Her voice chunk that arrived this recently is (or may still be) playing: covers the player's lead cushion
  // (120 ms), device output latency and mic capture buffering. A chunk arriving faster than playback still counts.
  refWindowMs: 350,
  // A voice cut-in must be this much louder (RMS) than the learned echo level from her playback.
  echoMargin: 1.45,
  // Start high so echo never slips through before the bleed level is learned, then learn down fast from gated
  // frames (ratio mic/playback). While a frame is gated it can also learn up if her echo is louder than guessed;
  // a passing voice freezes the estimate so talking over her never teaches the gate to treat the user as echo.
  initialGain: 1.5,
  maxGain: 3,
  minGain: 0.02,
  gainDown: 0.35,
  gainUp: 0.15,
  minRef: 0.002,
  floor0: 0.0015,
  floorMin: 0.0025,
  // Noise-gate strength, 0-100 (the panel slider): 50 is the balanced gate above, 100 the strongest, 0 off.
  level: 50,
};
const clampLevel = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Number(v))) : GATE.level);

export function createAudioGate({
  refWindowMs = GATE.refWindowMs, echoMargin = GATE.echoMargin, initialGain = GATE.initialGain,
  maxGain = GATE.maxGain, minGain = GATE.minGain, gainDown = GATE.gainDown, gainUp = GATE.gainUp,
  minRef = GATE.minRef, floor0 = GATE.floor0, floorMin = GATE.floorMin, level = GATE.level,
} = {}) {
  let floor = floor0, gain = null, playing = [], strength = clampLevel(level);
  const refLevel = (at) => {
    let ref = 0;
    for (const p of playing) if (at - p.at <= refWindowMs && p.rms > ref) ref = p.rms;
    return ref;
  };
  const prune = (at) => { playing = playing.filter((p) => at - p.at <= refWindowMs); };
  return {
    get floor() { return floor; },
    get gain() { return gain; },
    /** Current noise-gate strength (0-100). */
    get level() { return strength; },
    /** Change the noise-gate strength at once (real-time, even mid-call): 0 passes everything, 100 gates hardest. */
    setLevel(v) { strength = clampLevel(v); },
    /** A chunk of her voice going to the player: its RMS and when it arrived (ms, same clock as push). */
    notePlayback(rms, at = 0) {
      if (!Number.isFinite(rms) || rms <= 0) return;
      prune(at);
      playing.push({ at, rms });
    },
    /** Playback stopped (cut in, interrupt, hang-up): no stale reference keeps gating the mic. */
    stopPlayback() { playing = []; },
    push(data, { speaking = false, at = 0 } = {}) {
      const rms = rmsOf(data);
      const s = strength / 100;
      // Strength scales the room-noise bar (x1.4 at 50, x2.2 at 100) and the echo margin (x1 at 50, x1.3 at 100).
      const bar = Math.max(floorMin, floor * (0.6 + 1.6 * s));
      if (!speaking) {
        // Learn the room while she is silent, then gate steady ambience against that floor.
        if (rms < floor * 1.5) floor += (rms - floor) * 0.02;
        else if (rms < 0.02) floor += (rms - floor) * 0.005;
        gain = null; // a fresh reply re-learns the echo coupling
        return s <= 0 || rms >= bar ? data : silenceLike(data);
      }
      prune(at);
      const ref = refLevel(at);
      if (s <= 0) return data; // gate off: the mic passes straight through
      if (ref < minRef) return rms < bar ? silenceLike(data) : data;
      if (gain === null) gain = Math.min(maxGain, Math.max(minGain, initialGain));
      const ratio = rms / ref;
      if (rms < Math.max(bar, gain * ref * echoMargin * (0.7 + 0.6 * s))) {
        // Gated: looks like her echo. Learn the bleed ratio in both directions while gated.
        gain += (ratio - gain) * (ratio < gain ? gainDown : gainUp);
        gain = Math.min(maxGain, Math.max(minGain, gain));
        return silenceLike(data);
      }
      // Clear of the echo bar: the user's voice, passed through untouched (with whatever echo rides on it).
      return data;
    },
  };
}
