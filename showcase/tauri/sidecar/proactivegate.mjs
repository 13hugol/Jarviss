// Two-frame proactive video gate shared by the idle proactive screen watcher and post-action verification.
// Gemini Live's `proactiveVideo` may speak on every received image frame, so holding the first changed frame
// until a second distinct-in-time frame confirms it prevents single-frame flicker triggers and premature "done"
// claims before proactive video has visually checked 2 frames.

export const CONFIRM_FRAMES = 2;
export const DEFAULT_MIN_FRAME_GAP_MS = 450;
export const DEFAULT_VERIFY_GAP_MS = 800;
export const DEFAULT_VERIFY_TIMEOUT_MS = 5000;

/** Desktop UI/app actions whose spoken completion confirmation must wait for 2 post-action frames when proactive video is ON. */
export const VISUAL_CONFIRM_TOOLS = new Set(['open', 'act_in_app']);

export const isVisualConfirmTool = (name) => VISUAL_CONFIRM_TOOLS.has(String(name ?? ''));

/** Wait `ms` ms, resolving early with false if `signal` aborts. */
export function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    t.unref?.();
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * Stateful 2-frame gate for proactive video streams.
 * - Identical to `confirmedSig` (no pending frame): skip.
 * - First frame off `confirmedSig`: hold as `pending` (`count: 1`). Do NOT push yet.
 * - Second frame reverting back to `confirmedSig`: flicker → reset `pending`, skip.
 * - Second frame arriving `< minGapMs` after frame 1: wait for a real second tick.
 * - Second frame arriving `>= minGapMs` later and still off `confirmedSig`: emit `[frame1, frame2]` together
 *   and advance `confirmedSig` to frame 2.
 */
export function createProactiveFrameGate({ requiredFrames = CONFIRM_FRAMES, minGapMs = DEFAULT_MIN_FRAME_GAP_MS, now = Date.now } = {}) {
  const req = Math.max(2, Math.round(requiredFrames));
  let confirmedSig = null;
  let pending = [];

  const resetPending = () => { pending = []; };
  const reset = () => { confirmedSig = null; pending = []; };
  const markConfirmed = (sig) => {
    if (sig != null && sig !== '') confirmedSig = sig;
    pending = [];
  };

  function ingest(frame) {
    if (!frame || frame.data == null) return { action: 'skip', reason: 'empty', count: pending.length };
    const at = Number.isFinite(frame.at) ? frame.at : now();
    const sig = frame.sig;
    if (confirmedSig !== null && sig === confirmedSig) {
      if (pending.length) {
        pending = [];
        return { action: 'skip', reason: 'flicker_reset', count: 0 };
      }
      return { action: 'skip', reason: 'unchanged', count: 0 };
    }
    if (pending.length) {
      const last = pending[pending.length - 1];
      if (at - last.at < minGapMs) {
        return { action: 'skip', reason: 'too_soon', count: pending.length };
      }
    }
    pending.push({ sig, data: frame.data, mimeType: frame.mimeType || 'image/jpeg', at });
    if (pending.length < req) {
      return { action: 'hold', count: pending.length, required: req };
    }
    const frames = pending.slice(-req);
    confirmedSig = frames[frames.length - 1].sig;
    pending = [];
    return { action: 'emit', frames, count: frames.length, required: req };
  }

  return {
    ingest,
    reset,
    resetPending,
    markConfirmed,
    get confirmedSig() { return confirmedSig; },
    get pendingCount() { return pending.length; },
  };
}

/**
 * Capture and push `requiredFrames` (2) fresh post-action frames before a tool response confirms completion.
 * Never hangs if screen capture is privacy-blocked, unavailable, or aborted by barge-in.
 */
export async function verifyTwoFrames({
  capture,
  push,
  signal,
  requiredFrames = CONFIRM_FRAMES,
  gapMs = DEFAULT_VERIFY_GAP_MS,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  sleep = abortableSleep,
  now = Date.now,
} = {}) {
  const req = Math.max(2, Math.round(requiredFrames));
  const deadline = now() + timeoutMs;
  const captured = [];

  for (let i = 0; i < req; i++) {
    if (signal?.aborted) return { status: 'aborted', frames: captured.length, lastSig: null };
    if (now() >= deadline) return { status: 'unavailable', frames: captured.length, lastSig: null, error: 'timed out' };
    if (i > 0) {
      const waitMs = Math.min(gapMs, Math.max(0, deadline - now()));
      const ok = await sleep(waitMs, signal);
      if (!ok || signal?.aborted) return { status: 'aborted', frames: captured.length, lastSig: null };
    }
    let res;
    try {
      res = await capture();
    } catch (err) {
      return { status: 'unavailable', frames: captured.length, lastSig: null, error: String(err?.message ?? err) };
    }
    if (signal?.aborted) return { status: 'aborted', frames: captured.length, lastSig: null };
    if (!res || res.skippedPrivacy) {
      return { status: res?.skippedPrivacy ? 'blocked' : 'unavailable', frames: captured.length, lastSig: null };
    }
    if (!res.data) {
      return { status: 'unavailable', frames: captured.length, lastSig: null, error: 'empty frame' };
    }
    captured.push(res);
  }

  for (const f of captured) {
    if (signal?.aborted) return { status: 'aborted', frames: 0, lastSig: null };
    push(f);
  }
  const last = captured[captured.length - 1];
  return { status: 'ready', frames: captured.length, lastSig: last?.sig ?? null };
}

/** Format the tool-result annotation that enforces 2-frame visual approval before speaking confirmation. */
export function formatVisualConfirmNote(name, verify, requiredFrames = CONFIRM_FRAMES) {
  if (!verify || verify.status === 'aborted') return '';
  if (verify.status === 'ready' && verify.frames >= requiredFrames) {
    return `\n[VISUAL_CONFIRM_GATE ${verify.frames}/${requiredFrames}]: Proactive video captured ${verify.frames} post-action frames after "${name}" and sent them now. Inspect BOTH frames before confirming. Confirm completion ONLY if BOTH frames visibly show the expected result. If either frame looks unchanged, loading, wrong, or failed, do NOT say done — report what you see or retry with a different strategy.`;
  }
  if (verify.status === 'blocked') {
    return `\n[VISUAL_CONFIRM_GATE 0/${requiredFrames}]: Privacy Guard blocked proactive video capture after "${name}". Do NOT claim visual approval — state plainly that you couldn't visually confirm it.`;
  }
  const n = Number(verify.frames || 0);
  return `\n[VISUAL_CONFIRM_GATE ${n}/${requiredFrames}]: Only ${n}/${requiredFrames} proactive video frames were available after "${name}". Do NOT claim visual approval yet — say you couldn't visually confirm it yet.`;
}
