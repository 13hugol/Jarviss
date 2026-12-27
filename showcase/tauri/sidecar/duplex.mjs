// One Gemini Live Duplex 1 call: full-duplex streaming over the Live Interactions API (WebSocket). Unlike the
// BidiGenerateContent transport in live.mjs, the model listens and speaks at once on a continuous 24 kHz output
// stream: there are no turn-complete or interrupted signals in the usual place, so her turns come from the
// transcript start/stop events and interaction status. A 200 ms zero-PCM keepalive keeps inference alive whatever
// the mic is doing (the API requires input every 100-500 ms, including during tool calls). The socket and the SDK
// calls are injected through api(key) so tests can drive a fake; emit() and the methods on the returned object are
// the same as createLive, so livebrain.mjs and livecall.mjs drive both transports the same way.
//   {type:'state', state}          connecting | listening | thinking | speaking | closed
//   {type:'turn'}                  their new turn (a user transcript started)
//   {type:'audio', id, rate, pcm}  a chunk of her voice (base64 PCM16 mono); one id per spoken segment
//   {type:'audioEnd', id}          that segment's spoken words are done
//   {type:'caption', who, text, done, interim?}  who: user | jarvis; whole turn so far; done at its end
//   {type:'interrupted'}           you cut in: stop playback now
//   {type:'toolCall', calls}       [{id, name, args}]; answer with respond()
//   {type:'interactionStatus', status}  IN_PROGRESS | IDLE (reported on interaction.status_update)
//   {type:'usage', usage}          server usage metadata when provided
//   {type:'reconnecting', attempt} reattaching to the same interaction after requires_reconnection
//   {type:'error', reason, message}  reason: key | quota | network | dropped; the call is over
// Difference from BidiGenerateContent: Duplex has no mid-session text input (pushNote drops silently) and no
// input.audio.stop (endAudioStream is a no-op); function results go back as function_result events (no scheduling).
import { reasonFor, val } from './live.mjs';
import { DUPLEX_LIVE_MODEL, isDuplexModel } from './voicemode.mjs';

export const DUPLEX_IN_RATE = 16000;
export const DUPLEX_OUT_RATE = 24000;
export const DUPLEX_KEEPALIVE_MS = 200;
export const DUPLEX_SILENCE_BYTES = DUPLEX_IN_RATE * 2 * DUPLEX_KEEPALIVE_MS / 1000; // 200 ms of 16 kHz 16-bit mono
// Hard limits on the two network steps of opening a call. The SDK's default retry policy sits on a 429 for ~30 s
// before throwing (the overlay looked stuck on Connecting), so create opts out of retries and each step gets a deadline.
export const DUPLEX_CREATE_TIMEOUT_MS = 20000;
export const DUPLEX_CONNECT_TIMEOUT_MS = 15000;
const SILENCE_B64 = Buffer.alloc(DUPLEX_SILENCE_BYTES).toString('base64');
const RETRIES = 3;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toB64 = (x) => (typeof x === 'string' ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length).toString('base64'));
// Silence on the continuous output stream (padding, gaps): don't send it to the player or count it as speaking.
const SILENCE_PEAK = 48;
function isSilentPcm(b64) {
  let b;
  try { b = Buffer.from(b64, 'base64'); } catch { return true; }
  for (let i = 0; i + 1 < b.length; i += 2) {
    const v = b.readInt16LE(i);
    if (v > SILENCE_PEAK || v < -SILENCE_PEAK) return false;
  }
  return true;
}

/** The real Live Interactions client for a key (experimental SDK surface; kept behind this factory for tests). */
export async function duplexApi(key, load = () => import('@google/genai')) {
  const { GoogleGenAI } = await load();
  const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
  return {
    create: (params) => ai.interactions.create({ ...params, api_version: 'v1beta' }, { retries: { strategy: 'none' }, timeout_ms: DUPLEX_CREATE_TIMEOUT_MS }),
    connect: (id) => ai.interactions.connect(id, { transport: 'websocket', api_version: 'v1beta' }, { timeout_ms: DUPLEX_CONNECT_TIMEOUT_MS }),
  };
}

/**
 * key, systemInstruction and tools may be values or functions (read again when the interaction is created).
 * api defaults to duplexApi(key). thinking.level: Gemini Live Duplex 1 accepts low | medium | high (Minimal/absent
 * becomes Medium when this transport is called directly; createLiveBrain also maps the app's unset/Minimal default to
 * Medium, Google's documented Duplex default for reliable tool calling); Gemini Live 1 accepts minimal | low | medium | high (Minimal/absent becomes Minimal).
 * voice: a prebuilt voice name; absent or a replica id leaves
 * Google's Duplex default (Fola). proactiveVideo
 * is accepted for the common transport options; Duplex streams video frames whenever pushImage is called.
 */
export function createDuplexLive({ emit, key, model = DUPLEX_LIVE_MODEL, voice, speechLang = 'auto', systemInstruction = '', tools, thinking = null, log = () => {}, api, load }) {
  let client = null, session = null, interactionId = null, gen = 0, stopped = true, tries = 0;
  let keepTimer = null, lastAudioAt = 0;
  let audioSeq = 0, audioId = null, audioLive = false; // current spoken segment: id + whether real audio went out
  let callSeq = 0, inProgress = false, reconnectWanted = false;
  let sentTools; // declarations sent at create/update, for refreshContext's diff
  const unseenEvents = new Set();
  const safeLog = (kind, data) => { try { log(kind, data); } catch {} };
  const transcripts = new Map(); // transcript_id → { source: 'user' | 'model', text }
  // Streamed tool calls can arrive as step.start/step.delta (arguments_delta)/step.stop instead of one function_call
  // event. Accumulate them by step index and emit once, on step.stop or requires_action, deduped by call id so a
  // later top-level function_call for the same call is not run twice.
  const pending = new Map(); // step index → { id, name, raw, text, fromDelta }
  const emittedCalls = new Set();
  const parseArgs = (raw) => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { args: raw, ok: true };
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? { args: v, ok: true } : { args: {}, ok: false };
      } catch { return { args: {}, ok: false }; }
    }
    return { args: {}, ok: true };
  };
  const emitCall = (id, name, rawArgs, via = 'function_call') => {
    if (!name) return;
    const callId = id || ('duplex-call-' + (++callSeq));
    if (emittedCalls.has(callId)) return;
    emittedCalls.add(callId);
    const { args, ok: parseOk } = parseArgs(rawArgs);
    safeLog('duplex_tool_call', { via, id: callId, name, argKeys: Object.keys(args), parseOk });
    setState('thinking');
    emit({ type: 'toolCall', calls: [{ id: callId, name, args }] });
  };
  const flushPendingCalls = (via = 'requires_action') => {
    let flushed = 0;
    for (const [index, p] of [...pending]) {
      pending.delete(index);
      emitCall(p.id, p.name, p.fromDelta ? p.text : (p.raw ?? p.text), via);
      flushed++;
    }
    return flushed;
  };
  const live = { state: 'closed', get inProgress() { return inProgress; } };
  const setState = (s) => { if (live.state !== s) { live.state = s; emit({ type: 'state', state: s }); } };
  const rotateAudio = () => { audioId = 'duplex-a' + (++audioSeq); audioLive = false; };

  const stopKeepalive = () => { if (keepTimer) clearInterval(keepTimer); keepTimer = null; };
  const sendEvent = (ev) => {
    const s = session;
    if (!s || stopped) return;
    try {
      const p = s.send(ev);
      if (p && typeof p.catch === 'function') p.catch((err) => { if (!stopped && session === s) fail(reasonFor(String(err?.message ?? err)) ?? 'network', String(err?.message ?? err)); });
    } catch (err) {
      if (!stopped && session === s) fail(reasonFor(String(err?.message ?? err)) ?? 'network', String(err?.message ?? err));
    }
  };

  function fail(reason, message) {
    stopped = true; gen++;
    stopKeepalive();
    const s = session; session = null;
    if (s) {
      try { Promise.resolve(s.cancel?.()).catch(() => {}); } catch {}
      try { s.detach?.(); } catch {}
    }
    emit({ type: 'error', reason, message: String(message || reason) });
    setState('closed');
  }

  function startKeepalive() {
    stopKeepalive();
    lastAudioAt = 0;
    keepTimer = setInterval(() => {
      if (!session || stopped) return;
      if (Date.now() - lastAudioAt < DUPLEX_KEEPALIVE_MS) return;
      sendEvent({ event_type: 'input.audio.append', data: SILENCE_B64 });
    }, DUPLEX_KEEPALIVE_MS);
    keepTimer.unref?.();
  }

  function onEvent(ev) {
    switch (ev?.event_type) {
      case 'output.audio.append': {
        if (!ev.data || isSilentPcm(ev.data)) return;
        if (!audioId) rotateAudio();
        audioLive = true;
        setState('speaking');
        emit({ type: 'audio', id: audioId, rate: DUPLEX_OUT_RATE, pcm: ev.data });
        return;
      }
      case 'output.audio.start': {
        rotateAudio();
        return;
      }
      case 'output.audio.stop': {
        if (audioLive) emit({ type: 'audioEnd', id: audioId });
        audioLive = false; audioId = null;
        if (live.state === 'speaking' && !inProgress) setState('listening');
        return;
      }
      case 'output.transcript.start': {
        const source = ev.source === 'user' ? 'user' : 'model';
        transcripts.set(ev.transcript_id, { source, text: '' });
        if (source === 'user') emit({ type: 'turn' });
        else if (audioLive) rotateAudio(); // a new spoken segment gets a fresh id for cut-in handling
        return;
      }
      case 'output.transcript.delta': {
        const t = transcripts.get(ev.transcript_id);
        if (!t || !ev.text) return;
        if (ev.transcription_type === 'interim') {
          if (t.source === 'user') emit({ type: 'caption', who: 'user', text: t.text + ev.text, done: false, interim: true });
          return;
        }
        t.text += ev.text;
        if (t.source === 'user') emit({ type: 'caption', who: 'user', text: t.text, done: false });
        else { setState('speaking'); emit({ type: 'caption', who: 'jarvis', text: t.text, done: false }); }
        return;
      }
      case 'output.transcript.stop': {
        const t = transcripts.get(ev.transcript_id);
        transcripts.delete(ev.transcript_id);
        if (!t) return;
        if (t.source === 'user') {
          if (t.text) emit({ type: 'caption', who: 'user', text: t.text, done: true });
          return;
        }
        if (t.text) emit({ type: 'caption', who: 'jarvis', text: t.text, done: true });
        if (audioLive) emit({ type: 'audioEnd', id: audioId });
        rotateAudio();
        if (live.state === 'speaking' && !inProgress) setState('listening');
        return;
      }
      case 'function_call': {
        emitCall(ev.call_id ?? ev.id, ev.name, ev.arguments ?? ev.args, 'function_call');
        return;
      }
      case 'step.start': {
        const st = ev.step;
        if (st?.type === 'function_call') {
          const initial = st.arguments ?? st.args;
          pending.set(ev.index, {
            id: st.id ?? st.call_id, name: st.name,
            raw: typeof initial === 'string' ? undefined : initial,
            text: typeof initial === 'string' ? initial : '',
            fromDelta: false,
          });
          // A complete call carried on step.start with no deltas is emitted at step.stop (or requires_action).
        }
        return;
      }
      case 'step.delta': {
        if (ev.metadata?.total_usage && typeof ev.metadata.total_usage === 'object') {
          emit({ type: 'usage', usage: ev.metadata.total_usage });
        }
        if (ev.delta?.type === 'arguments_delta') {
          const p = pending.get(ev.index);
          if (p && typeof ev.delta.arguments === 'string') { p.fromDelta = true; p.text += ev.delta.arguments; }
        }
        return;
      }
      case 'step.stop': {
        const u = ev.usage ?? ev.step_usage;
        if (u && typeof u === 'object') emit({ type: 'usage', usage: u });
        const p = pending.get(ev.index);
        if (p) { pending.delete(ev.index); emitCall(p.id, p.name, p.fromDelta ? p.text : (p.raw ?? p.text), 'step.stop'); }
        return;
      }
      case 'output.interrupted': {
        emit({ type: 'interrupted' });
        rotateAudio();
        if (live.state === 'speaking' && !inProgress) setState('listening');
        return;
      }
      case 'interaction.status_update': {
        const st = String(ev.status ?? '').toLowerCase();
        safeLog('duplex_status', { status: st });
        if (st === 'in_progress') {
          if (!inProgress) { inProgress = true; emit({ type: 'interactionStatus', status: 'IN_PROGRESS' }); }
        } else if (st === 'requires_action') {
          // The interaction is waiting on a tool result, not idle: release any buffered call now (a producer may stop
          // without a step.stop) and keep inProgress true so the brain does not think the call went quiet.
          const n = flushPendingCalls('requires_action');
          if (!n && !emittedCalls.size) safeLog('duplex_requires_action_empty', {});
          if (!inProgress) { inProgress = true; emit({ type: 'interactionStatus', status: 'IN_PROGRESS' }); }
        } else if (st === 'idle' || st === 'completed') {
          flushPendingCalls('idle_flush');
          if (inProgress) { inProgress = false; emit({ type: 'interactionStatus', status: 'IDLE' }); }
          if (live.state === 'thinking' || live.state === 'speaking') setState('listening');
        }
        return;
      }
      case 'interaction.requires_reconnection': reconnectWanted = true; return;
      case 'usage': {
        if (ev.usage && typeof ev.usage === 'object') emit({ type: 'usage', usage: ev.usage });
        return;
      }
      case 'interaction.completed':
      case 'interaction.cancelled': if (!stopped) fail('dropped', 'The Live call ended.'); return;
      case 'error': {
        const msg = ev.error?.message || ev.message || JSON.stringify(ev.error ?? ev);
        fail(reasonFor(msg) ?? 'network', msg);
        return;
      }
      default: {
        if (ev?.usage && typeof ev.usage === 'object') emit({ type: 'usage', usage: ev.usage });
        const et = String(ev?.event_type ?? '');
        if (et && !['interaction.connected', 'interaction.created', 'media.active', 'media.standby'].includes(et) && !unseenEvents.has(et)) {
          unseenEvents.add(et);
          safeLog('duplex_unhandled', { event_type: et.slice(0, 64) });
        }
        return;
      }
    }
  }

  async function consume(conn, g) {
    try {
      for await (const ev of conn.receive()) {
        if (g !== gen || stopped) return;
        tries = 0;
        onEvent(ev);
        if (stopped) return;
      }
    } catch (err) {
      if (g !== gen || stopped) return;
      if (!reconnectWanted) { fail(reasonFor(String(err?.message ?? err)) ?? 'network', String(err?.message ?? err)); return; }
    }
    if (g !== gen || stopped) return;
    if (!reconnectWanted) { fail('dropped', 'The Live call ended.'); return; }
    // The server asked us to reattach (stream legs drain periodically on long calls): connect to the same interaction.
    if (++tries > RETRIES) { fail('dropped', 'The Live call kept dropping'); return; }
    stopKeepalive();
    session = null;
    audioId = null; audioLive = false;
    emit({ type: 'reconnecting', attempt: tries });
    await delay(250 * tries);
    if (g !== gen || stopped) return;
    await open(true);
  }

  async function open(reconnect) {
    const g = ++gen;
    reconnectWanted = false;
    if (!reconnect) setState('connecting');
    let conn;
    try {
      const k = val(key);
      if (!client) {
        if (!k) return fail('key', 'No Gemini key: add one on the keys card');
        client = await (api ? api(k) : duplexApi(k, load));
      }
      if (!interactionId) {
        const system = val(systemInstruction);
        const declarations = val(tools);
        sentTools = declarations;
        const requested = String(thinking?.level ?? '').toLowerCase();
        const levels = isDuplexModel(model) ? ['low', 'medium', 'high'] : ['minimal', 'low', 'medium', 'high'];
        const level = levels.includes(requested) ? requested : (isDuplexModel(model) ? 'medium' : 'minimal');
        const voiceName = voice && !/^voice(?:key)?_/i.test(voice) ? voice : null;
        const lang = val(speechLang);
        const speechLocale = lang && lang !== 'auto' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/.test(String(lang)) ? String(lang) : 'en-US';
        const params = {
          model, store: false,
          ...(system ? { system_instruction: system } : {}),
          ...(declarations?.length ? { tools: declarations } : {}),
          generation_config: {
            thinking_level: level,
            ...(voiceName ? { speech_config: [{ voice: voiceName, language: speechLocale }] } : {}),
            audio_config: { input_stream: 'audio/pcm;rate=' + DUPLEX_IN_RATE },
          },
        };
        let created;
        try { created = await client.create(params); }
        catch (err) {
          // An unsupported voice name must not kill the call: retry once with Google's Duplex default (Fola).
          if (params.generation_config.speech_config && /voice/i.test(String(err?.message ?? err))) {
            delete params.generation_config.speech_config;
            created = await client.create(params);
          } else throw err;
        }
        if (g !== gen || stopped) return;
        interactionId = created?.id;
        if (!interactionId) throw new Error('The Live Interactions API returned no interaction id');
        safeLog('duplex_open', {
          model,
          thinkingLevel: level,
          toolCount: declarations?.length ?? 0,
          toolBytes: declarations?.length ? JSON.stringify(declarations).length : 0,
          systemChars: system ? String(system).length : 0,
          speechLocale,
        });
      }
      conn = await client.connect(interactionId);
    } catch (err) {
      if (g !== gen || stopped) return;
      const message = err?.message ?? String(err);
      return fail(reasonFor(message) ?? 'network', message);
    }
    if (g !== gen || stopped) { try { conn.detach?.(); } catch {} return; }
    session = conn;
    setState('listening');
    if (isDuplexModel(model)) startKeepalive();
    consume(conn, g);
  }

  return Object.assign(live, {
    async start() {
      if (!stopped) return;
      stopped = false; interactionId = null; client = null; tries = 0; reconnectWanted = false;
      inProgress = false; audioSeq = 0; audioId = null; audioLive = false; transcripts.clear();
      pending.clear(); emittedCalls.clear(); unseenEvents.clear();
      await open(false);
    },
    stop() {
      if (stopped) return;
      stopped = true; gen++;
      stopKeepalive();
      transcripts.clear();
      pending.clear(); emittedCalls.clear();
      inProgress = false; audioId = null; audioLive = false;
      const s = session; session = null;
      if (s) {
        // Ask the server to finish the interaction (ends billing and keepalive), then close the socket locally.
        try { Promise.resolve(s.complete?.()).catch(() => {}); } catch {}
        setTimeout(() => { try { s.detach?.(); } catch {} }, 300).unref?.();
      }
      setState('closed');
    },
    /** Mic audio: 16 kHz 16-bit mono PCM, as bytes or base64. The keepalive fills in zeros whenever the mic pauses. */
    pushAudio(pcm) {
      lastAudioAt = Date.now();
      sendEvent({ event_type: 'input.audio.append', data: toB64(pcm) });
    },
    /** Duplex has no input.audio.stop: the keepalive already carries silence, so this is a no-op. */
    endAudioStream() {},
    /** One picture (a screenshot or a crop) into the call: a 1 FPS video frame. */
    pushImage(data, mimeType = 'image/jpeg') {
      sendEvent({ event_type: 'input.video.append', mime_type: mimeType, data: toB64(data) });
    },
    /** Mid-session text turn: supported on gemini-live-1 (mode="immediate" barge-in); dropped on Duplex 1. */
    pushNote(text) {
      if (isDuplexModel(model) || !session || stopped) return;
      const clean = String(text ?? '').trim();
      if (!clean) return;
      sendEvent({ event_type: 'input', content: [{ type: 'text', text: clean }], mode: 'immediate' });
    },
    /** Tool results: [{id, name, response}] with the call ids from toolCall; each goes back as a function_result. */
    respond(functionResponses) {
      for (const r of functionResponses ?? []) {
        const resp = r?.response && typeof r.response === 'object' ? r.response : { output: r?.response };
        const error = resp.error != null ? String(resp.error) : null;
        const output = resp.output ?? resp.result ?? '';
        const result = error ?? (typeof output === 'string' ? output : JSON.stringify(output));
        safeLog('duplex_tool_result', { id: r?.id, name: r?.name, isError: !!error, chars: result.length });
        sendEvent({
          event_type: 'function_result', call_id: r?.id, name: r?.name, is_error: !!error,
          result,
        });
      }
    },
    /** Refresh tools mid-session when they changed. Duplex rejects system_instruction updates, so only tools go. */
    refreshContext() {
      if (!session || stopped) return;
      const declarations = val(tools);
      if (JSON.stringify(declarations) === JSON.stringify(sentTools)) return;
      sentTools = declarations;
      sendEvent({ event_type: 'interaction.update', tools: Array.isArray(declarations) ? declarations : [] });
    },
  });
}
