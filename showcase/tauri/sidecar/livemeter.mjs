// Live & Duplex session usage meter: tracks elapsed duration, real audio in/out, video frames sent/skipped,
// turns, tool outcomes, reconnects, and server-reported usage. Token figures are clearly estimated approximations.
export const AUDIO_TOKENS_PER_SEC = 32;
export const FRAME_TOKENS_ESTIMATE = 258;

const b64Bytes = (x) => {
  if (!x) return 0;
  if (typeof x !== 'string') return x.byteLength ?? x.length ?? 0;
  const pad = x.endsWith('==') ? 2 : x.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((x.length * 3) / 4) - pad);
};

export function createLiveMeter({ model = '', inRate = 16000, now = Date.now } = {}) {
  const s = {
    startedAt: now(),
    model: String(model || ''),
    inBytes: 0,
    outBytes: 0,
    outRate: 24000,
    framesSent: 0,
    framesSkipped: 0,
    turns: 0,
    toolsOk: 0,
    toolsErr: 0,
    thoughts: 0,
    reconnects: 0,
    serverUsage: null,
  };

  return {
    reset(nextModel = s.model) {
      s.startedAt = now();
      s.model = String(nextModel || '');
      s.inBytes = 0;
      s.outBytes = 0;
      s.outRate = 24000;
      s.framesSent = 0;
      s.framesSkipped = 0;
      s.turns = 0;
      s.toolsOk = 0;
      s.toolsErr = 0;
      s.thoughts = 0;
      s.reconnects = 0;
      s.serverUsage = null;
    },
    noteAudioIn(data) { s.inBytes += b64Bytes(data); },
    noteAudioOut(data, rate = 24000) {
      s.outBytes += b64Bytes(data);
      if (Number.isFinite(rate) && rate > 0) s.outRate = rate;
    },
    noteFrame() { s.framesSent++; },
    noteFrameSkipped() { s.framesSkipped++; },
    noteTurn() { s.turns++; },
    noteTool(ok) { if (ok) s.toolsOk++; else s.toolsErr++; },
    noteThought() { s.thoughts++; },
    noteReconnect() { s.reconnects++; },
    noteUsage(usage) {
      if (usage && typeof usage === 'object') s.serverUsage = { ...usage };
    },
    snapshot() {
      const elapsedSec = Math.max(0, +(Math.max(0, now() - s.startedAt) / 1000).toFixed(1));
      const audioInSec = +(s.inBytes / (inRate * 2)).toFixed(1);
      const audioOutSec = +(s.outBytes / (s.outRate * 2)).toFixed(1);
      const estTokensIn = Math.round(audioInSec * AUDIO_TOKENS_PER_SEC + s.framesSent * FRAME_TOKENS_ESTIMATE);
      const estTokensOut = Math.round(audioOutSec * AUDIO_TOKENS_PER_SEC);
      return {
        model: s.model,
        elapsedSec,
        audioInSec,
        audioOutSec,
        framesSent: s.framesSent,
        framesSkipped: s.framesSkipped,
        turns: s.turns,
        toolsOk: s.toolsOk,
        toolsErr: s.toolsErr,
        thoughts: s.thoughts,
        reconnects: s.reconnects,
        estTokensIn,
        estTokensOut,
        ...(s.serverUsage ? { serverUsage: s.serverUsage } : {}),
      };
    },
  };
}
