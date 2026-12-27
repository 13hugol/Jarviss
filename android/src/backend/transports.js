// Unified voice & chat transport engine matching the PC sidecar:
// - BidiGenerateContent (gemini-4-live, gemini-4-live-translate)
// - Live Interactions API (gemini-live-1, gemini-live-duplex-1) with silence keepalive + streamed tool steps
// - Classic multi-turn chat (gemini-2.5-flash / pro) with tool execution loop + optional Web Speech TTS
import { GoogleGenAI, Modality } from '@google/genai';
import { isDuplexModel, isInteractionsModel, supportsProactiveVideo, createLiveMeter } from './features.js';
import { liveDeclarations, classicDeclarations, interactionsDeclarations } from './tools.js';

const URGENT_TOOLS = new Set(['phone_screenshot', 'phone_read_screen', 'phone_workflow', 'phone_wait_for', 'pc_ask']);
const PARALLEL_READ_TOOLS = new Set([
  'phone_battery', 'phone_network', 'phone_device_info', 'phone_list_apps', 'phone_current_app',
  'phone_notifications', 'phone_usage_stats', 'phone_sensors', 'phone_setting_get',
  'search_flows', 'list_flows', 'list_commitments', 'search_moments', 'list_moments',
  'read_note', 'search_notes', 'list_notes', 'self_status', 'pc_status', 'pc_messages',
]);

export const IN_RATE = 16000;
export const OUT_RATE = 24000;
const DUPLEX_KEEPALIVE_MS = 200;
const DUPLEX_SILENCE_BYTES = (IN_RATE * 2 * DUPLEX_KEEPALIVE_MS) / 1000;
const SILENCE_PEAK = 48;
const RETRIES = 3;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
export const b64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const SILENCE_B64 = b64(new Uint8Array(DUPLEX_SILENCE_BYTES));

function isSilentPcm(dataB64) {
  let bytes;
  try { bytes = unb64(dataB64); } catch { return true; }
  const view = new DataView(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2) * 2);
  for (let i = 0; i < view.byteLength; i += 2) {
    const v = view.getInt16(i, true);
    if (v > SILENCE_PEAK || v < -SILENCE_PEAK) return false;
  }
  return true;
}

const reasonFor = (text) => {
  const s = String(text ?? '');
  if (/api[ _-]?key|permission[ _-]?denied|unauthori[sz]ed|response: 40[13]\b/i.test(s)) return 'key';
  if (/quota|resource[ _-]?exhausted|rate[ -]?limit|\b429\b/i.test(s)) return 'quota';
  return null;
};
export function parseRetryAfterMs(text) {
  const s = String(text ?? '');
  const m = /retry in (?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(s);
  if (m && (m[1] || m[2] || m[3])) {
    const secs = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
    if (secs > 0) return secs * 1000;
  }
  const d = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(s);
  if (d) {
    const secs = Math.ceil(Number(d[1]));
    if (secs > 0) return secs * 1000;
  }
  if (/per day|daily|rpd|5 calls for today/i.test(s)) return 60 * 60 * 1000;
  return 65_000;
}

const expiredHandle = (text) => /session (?:was )?(?:not found|expired)|sessionresumption.*(?:invalid|expired)/i.test(String(text ?? ''));
const anotherClient = (text) => /already connected to an existing client/i.test(String(text ?? ''));

export function createEngine({ backend, execTool, getKey, getVersion, onEvent }) {
  let ai = null;
  let session = null;
  let interactionId = null;
  let keepTimer = null;
  let lastAudioAt = 0;
  let stopped = true;
  let connecting = false;
  let mode = 'idle'; // 'idle' | 'bidi' | 'interactions'
  let activeModel = '';
  let activeIsDuplex = false;
  let gen = 0;
  let handle = null;
  let tries = 0;
  let reconnectWanted = false;
  const cancelled = new Set();
  const pendingSteps = new Map();
  const emittedCalls = new Set();
  const transcripts = new Map();
  const meter = createLiveMeter({ inRate: IN_RATE });
  let classicHistory = [];
  let meterTimer = null;

  const emitMeter = () => onEvent({ type: 'meter', snap: meter.snapshot() });
  const stopKeepalive = () => { if (keepTimer) clearInterval(keepTimer); keepTimer = null; };
  const stopMeterTimer = () => { if (meterTimer) clearInterval(meterTimer); meterTimer = null; };

  const startKeepalive = () => {
    stopKeepalive();
    if (!activeIsDuplex) return; // Only Duplex 1 needs 200 ms zero-PCM keepalive; gemini-live-1 auto-suspends idle streams.
    lastAudioAt = 0;
    keepTimer = setInterval(() => {
      if (stopped || mode !== 'interactions' || !activeIsDuplex || !session) return;
      if (Date.now() - lastAudioAt < DUPLEX_KEEPALIVE_MS) return;
      try { session.send({ event_type: 'input.audio.append', data: SILENCE_B64 }); } catch {}
    }, DUPLEX_KEEPALIVE_MS);
  };

  function fail(reason, message) {
    const failedModel = activeModel || backend.data().config.liveModel;
    const rawMessage = String(message || reason);
    const retryAfterMs = reason === 'quota' ? parseRetryAfterMs(rawMessage) : 0;
    const text = reason === 'key'
      ? 'That key was refused — check the Gemini API key on Model.'
      : reason === 'quota'
        ? 'Gemini quota used up for now. Wait a bit, then reconnect.'
        : `Call ended: ${message || reason}`;
    hangUp(false);
    onEvent({ type: 'error', reason, message: text, rawMessage, model: failedModel, retryAfterMs });
  }

  function buildBidiConfig() {
    const cfg = backend.data().config;
    const model = cfg.liveModel;
    const translate = model === 'gemini-4-live-translate';
    const voice = (cfg.voiceId || '').trim() || cfg.liveVoice || 'Kore';
    const base = {
      responseModalities: [Modality.AUDIO],
      speechConfig: { voiceConfig: /^voice(?:key)?_/i.test(voice) ? { voice } : { prebuiltVoiceConfig: { voiceName: voice } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
    if (translate) {
      return { ...base, translationConfig: { targetLanguageCode: (cfg.targetLang || 'es').trim(), echoTargetLanguage: false } };
    }
    const level = cfg.liveThinking || 'minimal';
    return {
      ...base,
      tools: liveDeclarations({ nonBlocking: true }),
      systemInstruction: backend.buildSystemPrompt({ mode: 'live', version: getVersion() }),
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
      realtimeInputConfig: {
        automaticActivityDetection: { disabled: false },
        ...(model === 'gemini-4-live' ? { turnCoverage: 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO' } : {}),
      },
      ...(level !== 'minimal' ? { thinkingConfig: { thinkingLevel: level, includeThoughts: true } } : {}),
      ...(cfg.proactiveVideo && supportsProactiveVideo(model)
        ? { mediaResolution: 'MEDIA_RESOLUTION_HIGH', proactivity: { proactiveAudio: true, proactiveVideo: true } } : {}),
    };
  }

  async function runOneCall(fc, callGen, sendSingle) {
    const id = fc.id || fc.call_id || `call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (stopped || callGen !== gen || cancelled.has(id)) return;
    onEvent({ type: 'tool', id, name: fc.name, args: fc.args || {} });
    let output, isError = false;
    try {
      output = await execTool(fc.name, fc.args || {});
      meter.noteTool(true);
    } catch (e) {
      isError = true;
      output = `Error: ${e?.message || e}`;
      meter.noteTool(false);
    }
    if (stopped || callGen !== gen || cancelled.has(id)) { cancelled.delete(id); return; }
    const clipped = String(output).slice(0, 6000);
    onEvent({ type: 'toolEnd', id, name: fc.name, ok: !isError, output: clipped.slice(0, 220) });
    if (sendSingle && !stopped && callGen === gen && session) sendSingle({ id, name: fc.name, isError, output: clipped });
    emitMeter();
  }

  async function runCalls(calls, callGen, sendReply, streamEach = false) {
    onEvent({ type: 'status', state: 'thinking', text: 'Working…' });
    const reads = calls.filter((c) => PARALLEL_READ_TOOLS.has(c.name));
    const serial = calls.filter((c) => !PARALLEL_READ_TOOLS.has(c.name));
    const collected = [];
    const onDone = (r) => {
      if (streamEach) sendReply([r]);
      else collected.push(r);
    };
    const readJob = reads.length ? Promise.all(reads.map((fc) => runOneCall(fc, callGen, onDone))) : Promise.resolve();
    const serialJob = (async () => {
      for (const fc of serial) {
        if (stopped || callGen !== gen) break;
        await runOneCall(fc, callGen, onDone);
      }
    })();
    await Promise.all([readJob, serialJob]);
    if (!streamEach && collected.length && !stopped && callGen === gen && session) sendReply(collected);
  }

  function handleBidiMessage(m, callGen) {
    tries = 0;
    if (m.toolCallCancellation?.ids?.length) {
      for (const id of m.toolCallCancellation.ids) cancelled.add(id);
    }
    if (m.toolCall?.functionCalls?.length) {
      const level = backend.data().config.liveThinking || 'minimal';
      const supportsSched = supportsProactiveVideo(activeModel) && level === 'minimal';
      runCalls(m.toolCall.functionCalls, callGen, (results) => {
        try {
          session.sendToolResponse({
            functionResponses: results.map((r) => ({
              id: r.id,
              name: r.name,
              response: { output: r.output },
              ...(supportsSched ? { scheduling: URGENT_TOOLS.has(r.name) ? 'INTERRUPT' : 'WHEN_IDLE' } : {}),
            })),
          });
        } catch {}
      }, true);
    }
    const c = m.serverContent;
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) { openBidi(true); return; }
    if (c?.interrupted) onEvent({ type: 'interrupted' });
    if (c?.interimInputTranscription?.text) onEvent({ type: 'caption', who: 'me', text: c.interimInputTranscription.text, interim: true, append: true });
    if (c?.inputTranscription?.text) onEvent({ type: 'caption', who: 'me', text: c.inputTranscription.text, interim: false, append: true });
    for (const p of c?.modelTurn?.parts ?? []) {
      if (p.thought && p.text) { meter.noteThought?.(); onEvent({ type: 'thought', text: p.text }); continue; }
      const d = p.inlineData;
      if (d?.data && /^audio\//.test(d.mimeType ?? '')) {
        const rateMatch = /rate=(\d+)/i.exec(d.mimeType);
        const rate = rateMatch ? Number(rateMatch[1]) : OUT_RATE;
        meter.noteAudioOut(d.data, rate);
        onEvent({ type: 'audio', pcm: d.data, rate });
      }
    }
    if (c?.outputTranscription?.text) onEvent({ type: 'caption', who: 'jarvis', text: c.outputTranscription.text, interim: false, append: true });
    const status = m.interactionStatus ?? c?.interactionStatus;
    if (c?.turnComplete || status === 'IDLE') {
      meter.noteTurn();
      onEvent({ type: 'turnDone', busy: status === 'IN_PROGRESS' });
      emitMeter();
    } else if (status === 'IN_PROGRESS') {
      onEvent({ type: 'status', state: 'thinking', text: 'Thinking…' });
    }
  }

  async function openBidi(resuming, modelOverride = null) {
    if (resuming && ++tries > RETRIES) return fail('dropped', 'The call kept dropping.');
    const g = ++gen;
    const old = session;
    session = null;
    cancelled.clear();
    try { old?.close(); } catch {}
    onEvent({ type: 'status', state: 'thinking', text: resuming ? 'Reconnecting…' : 'Connecting…' });
    if (resuming) { await delay(250 * tries); if (g !== gen || stopped) return; }
    const key = getKey();
    if (!key) return fail('key', 'No Gemini key');
    ai ||= new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
    const cfg = backend.data().config;
    const useModel = modelOverride || activeModel || cfg.liveModel;
    activeModel = useModel;
    activeIsDuplex = false;
    try {
      let ready = false;
      const s = await ai.live.connect({
        model: useModel,
        config: buildBidiConfig(),
        callbacks: {
          onopen: () => {},
          onmessage: (m) => { if (g === gen && !stopped) handleBidiMessage(m, g); },
          onerror: () => {},
          onclose: (e) => {
            if (!ready || g !== gen || stopped) return;
            const why = reasonFor(e?.reason);
            if (why) return fail(why, e.reason);
            if (!handle) return fail('dropped', e?.reason || `Closed${e?.code ? ` (${e.code})` : ''}`);
            openBidi(true, useModel);
          },
        },
      });
      if (g !== gen || stopped) { try { s.close(); } catch {} return; }
      session = s;
      ready = true;
      connecting = false;
      onEvent({ type: 'connected', model: useModel });
    } catch (err) {
      if (g !== gen || stopped) return;
      const msg = err?.message ?? String(err);
      if (resuming && handle && expiredHandle(msg)) { handle = null; tries = 0; return openBidi(false, useModel); }
      if (resuming && anotherClient(msg) && tries < RETRIES) return openBidi(true, useModel);
      fail(reasonFor(msg) ?? 'network', msg);
    }
  }

  function emitInteractionCall(id, name, rawArgs, callGen) {
    if (!name) return;
    const callId = id || `ix-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (emittedCalls.has(callId)) return;
    emittedCalls.add(callId);
    let args = {};
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) args = rawArgs;
    else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try { const v = JSON.parse(rawArgs); if (v && typeof v === 'object') args = v; } catch {}
    }
    runCalls([{ id: callId, name, args }], callGen, (results) => {
      for (const r of results) {
        try {
          session.send({ event_type: 'function_result', call_id: r.id, name: r.name, is_error: r.isError, result: r.output });
        } catch {}
      }
    });
  }

  function handleInteractionEvent(ev, callGen) {
    switch (ev?.event_type) {
      case 'output.audio.append':
        if (!ev.data || isSilentPcm(ev.data)) return;
        meter.noteAudioOut(ev.data, OUT_RATE);
        onEvent({ type: 'audio', pcm: ev.data, rate: OUT_RATE });
        return;
      case 'output.audio.stop':
        return;
      case 'output.transcript.start': {
        const who = ev.source === 'user' ? 'me' : 'jarvis';
        transcripts.set(ev.transcript_id, { who, text: '' });
        return;
      }
      case 'output.transcript.delta': {
        const t = transcripts.get(ev.transcript_id);
        if (!t || !ev.text) return;
        if (ev.transcription_type === 'interim') {
          if (t.who === 'me') onEvent({ type: 'caption', who: 'me', text: t.text + ev.text, interim: true, append: false, segId: ev.transcript_id });
          return;
        }
        t.text += ev.text;
        onEvent({ type: 'caption', who: t.who, text: t.text, interim: false, append: false, segId: ev.transcript_id });
        return;
      }
      case 'output.transcript.stop': {
        const t = transcripts.get(ev.transcript_id);
        transcripts.delete(ev.transcript_id);
        if (t?.text) onEvent({ type: 'captionDone', who: t.who, text: t.text, segId: ev.transcript_id });
        return;
      }
      case 'function_call':
        emitInteractionCall(ev.call_id ?? ev.id, ev.name, ev.arguments ?? ev.args, callGen);
        return;
      case 'step.start': {
        const st = ev.step;
        if (st?.type === 'function_call') {
          const initial = st.arguments ?? st.args;
          pendingSteps.set(ev.index, {
            id: st.id ?? st.call_id, name: st.name,
            raw: typeof initial === 'string' ? undefined : initial,
            text: typeof initial === 'string' ? initial : '',
            fromDelta: false,
          });
        }
        return;
      }
      case 'step.delta':
        if (ev.metadata?.total_usage) meter.noteUsage(ev.metadata.total_usage);
        if (ev.delta?.type === 'arguments_delta') {
          const p = pendingSteps.get(ev.index);
          if (p && typeof ev.delta.arguments === 'string') { p.fromDelta = true; p.text += ev.delta.arguments; }
        }
        return;
      case 'step.stop': {
        if (ev.usage ?? ev.step_usage) meter.noteUsage(ev.usage ?? ev.step_usage);
        const p = pendingSteps.get(ev.index);
        if (p) { pendingSteps.delete(ev.index); emitInteractionCall(p.id, p.name, p.fromDelta ? p.text : (p.raw ?? p.text), callGen); }
        return;
      }
      case 'output.interrupted':
        onEvent({ type: 'interrupted' });
        return;
      case 'interaction.status_update': {
        const st = String(ev.status ?? '').toLowerCase();
        if (st === 'requires_action') {
          for (const [idx, p] of [...pendingSteps]) {
            pendingSteps.delete(idx);
            emitInteractionCall(p.id, p.name, p.fromDelta ? p.text : (p.raw ?? p.text), callGen);
          }
          onEvent({ type: 'status', state: 'thinking', text: 'Working…' });
        } else if (st === 'idle' || st === 'completed') {
          meter.noteTurn();
          onEvent({ type: 'turnDone', busy: false });
          emitMeter();
        } else if (st === 'in_progress') {
          onEvent({ type: 'status', state: 'thinking', text: 'Thinking…' });
        }
        return;
      }
      case 'interaction.requires_reconnection':
        reconnectWanted = true;
        return;
      case 'usage':
        if (ev.usage) meter.noteUsage(ev.usage);
        return;
      case 'interaction.completed':
      case 'interaction.cancelled':
        if (!stopped) fail('dropped', 'The Live call ended.');
        return;
      case 'error': {
        const msg = ev.error?.message || ev.message || 'Live Interactions error';
        fail(reasonFor(msg) ?? 'network', msg);
        return;
      }
    }
  }

  async function consumeInteractions(conn, callGen) {
    try {
      for await (const ev of conn.receive()) {
        if (callGen !== gen || stopped) return;
        tries = 0;
        handleInteractionEvent(ev, callGen);
        if (stopped) return;
      }
    } catch (err) {
      if (callGen !== gen || stopped) return;
      if (!reconnectWanted) { fail(reasonFor(String(err?.message ?? err)) ?? 'network', String(err?.message ?? err)); return; }
    }
    if (callGen !== gen || stopped) return;
    if (!reconnectWanted) { fail('dropped', 'The Live call ended.'); return; }
    if (++tries > RETRIES) { fail('dropped', 'The Live call kept dropping.'); return; }
    stopKeepalive();
    session = null;
    meter.noteReconnect();
    await delay(250 * tries);
    if (callGen !== gen || stopped) return;
    await openInteractions(true);
  }

  async function openInteractions(reconnect, modelOverride = null) {
    const g = ++gen;
    reconnectWanted = false;
    onEvent({ type: 'status', state: 'thinking', text: reconnect ? 'Reconnecting…' : 'Connecting…' });
    const key = getKey();
    if (!key) return fail('key', 'No Gemini key');
    const cfg = backend.data().config;
    const model = modelOverride || activeModel || cfg.liveModel;
    const duplex = isDuplexModel(model);
    activeModel = model;
    activeIsDuplex = duplex;
    ai ||= new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
    try {
      if (!interactionId) {
        const req = String(cfg.liveThinking || '').toLowerCase();
        const level = duplex
          ? (['low', 'medium', 'high'].includes(req) ? req : 'medium')
          : (['minimal', 'low', 'medium', 'high'].includes(req) ? req : 'minimal');
        const voice = (cfg.voiceId || '').trim() || cfg.liveVoice || '';
        const voiceName = voice && !/^voice(?:key)?_/i.test(voice) ? voice : null;
        const speechLocale = cfg.speechLang && cfg.speechLang !== 'auto' ? cfg.speechLang : 'en-US';
        const params = {
          model,
          store: false,
          system_instruction: backend.buildSystemPrompt({ mode: 'live', version: getVersion() }),
          tools: interactionsDeclarations({ lean: duplex, descLimit: duplex ? 140 : 240 }),
          generation_config: {
            thinking_level: level,
            ...(voiceName ? { speech_config: [{ voice: voiceName, language: speechLocale }] } : {}),
            audio_config: { input_stream: `audio/pcm;rate=${IN_RATE}` },
          },
          api_version: 'v1beta',
        };
        let created;
        try {
          created = await ai.interactions.create(params, { retries: { strategy: 'none' }, timeout_ms: 20000 });
        } catch (err) {
          if (params.generation_config.speech_config && /voice/i.test(String(err?.message ?? err))) {
            delete params.generation_config.speech_config;
            created = await ai.interactions.create(params, { retries: { strategy: 'none' }, timeout_ms: 20000 });
          } else throw err;
        }
        if (g !== gen || stopped) return;
        interactionId = created?.id;
        if (!interactionId) throw new Error('Live Interactions API returned no interaction id.');
      }
      // Browser WebSockets cannot send x-goog-api-key headers: @google/genai requires an interaction-scoped ephemeral auth_token.
      const tokRes = await ai.interactions.authTokens.create(interactionId, { api_version: 'v1beta' });
      const authToken = tokRes?.auth_token;
      if (!authToken) throw new Error('Live Interactions API returned no ephemeral auth token.');
      if (g !== gen || stopped) return;
      const wsAi = new GoogleGenAI({ apiKey: authToken, httpOptions: { apiVersion: 'v1beta' } });
      const conn = await wsAi.interactions.connect(interactionId, { transport: 'websocket', api_version: 'v1beta' }, { timeout_ms: 15000 });
      if (g !== gen || stopped) { try { conn.detach?.(); } catch {} return; }
      session = conn;
      connecting = false;
      if (duplex) startKeepalive();
      onEvent({ type: 'connected', model });
      consumeInteractions(conn, g);
    } catch (err) {
      if (g !== gen || stopped) return;
      const msg = err?.message ?? String(err);
      fail(reasonFor(msg) ?? 'network', msg);
    }
  }

  async function startLive({ modelOverride = null } = {}) {
    if (!stopped || connecting) return;
    const cfg = backend.data().config;
    const targetModel = modelOverride || cfg.liveModel;
    ai = null;
    handle = null;
    interactionId = null;
    activeModel = targetModel;
    activeIsDuplex = isDuplexModel(targetModel);
    tries = 0;
    stopped = false;
    connecting = true;
    cancelled.clear();
    pendingSteps.clear();
    emittedCalls.clear();
    transcripts.clear();
    meter.reset(targetModel);
    stopMeterTimer();
    meterTimer = setInterval(() => { if (!stopped && !document.hidden) emitMeter(); }, 2000);
    if (isInteractionsModel(targetModel)) {
      mode = 'interactions';
      await openInteractions(false, targetModel);
    } else {
      mode = 'bidi';
      await openBidi(false, targetModel);
    }
  }

  function hangUp(emitClosed = true) {
    const wasOpen = !stopped || connecting;
    const snap = meter.snapshot();
    stopped = true;
    connecting = false;
    gen++;
    stopKeepalive();
    stopMeterTimer();
    const s = session;
    const m = mode;
    session = null;
    mode = 'idle';
    interactionId = null;
    handle = null;
    tries = 0;
    cancelled.clear();
    pendingSteps.clear();
    emittedCalls.clear();
    transcripts.clear();
    if (s) {
      if (m === 'interactions') {
        try { Promise.resolve(s.complete?.()).catch(() => {}); } catch {}
        setTimeout(() => { try { s.detach?.(); } catch {} }, 300);
      } else {
        try { s.close?.(); } catch {}
      }
    }
    if (wasOpen && snap.elapsedSec > 1) {
      backend.bumpUsage({ liveMinutes: Math.max(0.1, Math.round((snap.elapsedSec / 60) * 10) / 10), tokens: (snap.estTokensIn || 0) + (snap.estTokensOut || 0) });
    }
    if (emitClosed) onEvent({ type: 'closed', snap });
  }

  function pushAudio(bytes) {
    if (stopped || !session) return;
    const data = b64(bytes);
    meter.noteAudioIn(bytes);
    lastAudioAt = Date.now();
    try {
      if (mode === 'interactions') session.send({ event_type: 'input.audio.append', data });
      else session.sendRealtimeInput({ audio: { data, mimeType: `audio/pcm;rate=${IN_RATE}` } });
    } catch {}
  }

  function pushAudioB64(data, byteLen = 1280) {
    if (stopped || !session || !data) return;
    meter.noteAudioIn(new Uint8Array(byteLen));
    lastAudioAt = Date.now();
    try {
      if (mode === 'interactions') session.send({ event_type: 'input.audio.append', data });
      else session.sendRealtimeInput({ audio: { data, mimeType: `audio/pcm;rate=${IN_RATE}` } });
    } catch {}
  }

  function pushFrame(data, mimeType = 'image/jpeg') {
    if (stopped || !session || !data) return;
    meter.noteFrame();
    try {
      if (mode === 'interactions') session.send({ event_type: 'input.video.append', mime_type: mimeType, data });
      else session.sendRealtimeInput({ video: { data, mimeType } });
    } catch {}
  }

  function sendLiveText(text) {
    if (stopped || !session) return false;
    if (mode === 'interactions') {
      if (activeIsDuplex) return false; // Duplex 1 doesn't accept mid-session discrete text input.
      try {
        session.send({ event_type: 'input', content: [{ type: 'text', text }], mode: 'immediate' });
        return true;
      } catch { return false; }
    }
    try {
      session.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
      return true;
    } catch { return false; }
  }

  // ---- Classic chat mode (full multi-step function calling loop on the same Gemini key) ----
  async function sendClassic(text, { image = null } = {}) {
    const key = getKey();
    if (!key) throw new Error('Add your Gemini API key on the Model page first.');
    const cfg = backend.data().config;
    const model = cfg.classicModel || 'gemini-2.5-flash';
    const client = new GoogleGenAI({ apiKey: key });
    const parts = [{ text }];
    if (image?.data) parts.push({ inlineData: { data: image.data, mimeType: image.mimeType || 'image/jpeg' } });
    classicHistory.push({ role: 'user', parts });
    const systemInstruction = backend.buildSystemPrompt({ mode: 'classic', version: getVersion() });
    let finalText = '';
    for (let step = 0; step < 6; step++) {
      onEvent({ type: 'status', state: 'thinking', text: step ? 'Working…' : 'Thinking…' });
      const res = await client.models.generateContent({
        model,
        contents: classicHistory,
        config: {
          systemInstruction,
          tools: classicDeclarations(),
        },
      });
      const tok = res?.usageMetadata?.totalTokenCount || 0;
      if (tok) backend.bumpUsage({ requests: step === 0 ? 1 : 0, tokens: tok });
      else if (step === 0) backend.bumpUsage({ requests: 1 });
      const calls = res?.functionCalls || [];
      const candContent = res?.candidates?.[0]?.content;
      if (candContent) classicHistory.push(candContent);
      if (!calls.length) {
        finalText = res?.text || candContent?.parts?.map((p) => p.text || '').join('') || 'Done.';
        break;
      }
      const fnParts = [];
      for (const fc of calls) {
        const id = fc.id || `cl-${Date.now()}`;
        onEvent({ type: 'tool', id, name: fc.name, args: fc.args || {} });
        let output, ok = true;
        try { output = await execTool(fc.name, fc.args || {}); }
        catch (e) { ok = false; output = `Error: ${e?.message || e}`; }
        onEvent({ type: 'toolEnd', id, name: fc.name, ok, output: String(output).slice(0, 220) });
        fnParts.push({ functionResponse: { name: fc.name, response: { output: String(output).slice(0, 6000) } } });
      }
      classicHistory.push({ role: 'user', parts: fnParts });
    }
    classicHistory = classicHistory.slice(-24);
    if (cfg.speakClassic && 'speechSynthesis' in window && finalText) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(finalText.replace(/[*`#]/g, ''));
        u.rate = 1.02;
        window.speechSynthesis.speak(u);
      } catch {}
    }
    onEvent({ type: 'status', state: 'idle', text: 'Ready.' });
    return finalText;
  }

  return {
    get isOpen() { return !stopped && !!session; },
    get isConnecting() { return connecting; },
    get isActive() { return !stopped || connecting; },
    get mode() { return mode; },
    get activeModel() { return activeModel; },
    get textCapable() { return !stopped && !!session && (mode === 'bidi' || (mode === 'interactions' && !activeIsDuplex)); },
    meter,
    startLive,
    hangUp,
    pushAudio,
    pushAudioB64,
    pushFrame,
    sendLiveText,
    sendClassic,
    resetChat: () => { classicHistory = []; },
    noteFrameSkipped: () => meter.noteFrameSkipped?.(),
  };
}
