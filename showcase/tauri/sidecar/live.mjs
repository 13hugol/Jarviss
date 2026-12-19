// One Gemini Live call (speech to speech over one open socket, with the user's own AI Studio key). Mic audio goes in
// as 16 kHz PCM, her voice comes back as 24 kHz PCM, and Gemini's own voice activity detection decides when you've
// stopped and when you cut in. Calls outlive Google's session limit: the server hands out resumption handles, and a
// goAway or a drop reconnects with the last good one. The socket is injected (connect has the SDK's shape,
// ai.live.connect), so tests drive a fake one. Everything Jarvis-specific (prompt, tools, playback, the panel) stays
// with the caller; this only reports what happened through emit():
//   {type:'state', state}          connecting | listening | thinking | speaking | closed
//   {type:'turn'}                  their new turn: the first words heard after her last turn ended (before its caption)
//   {type:'audio', id, rate, pcm}  a chunk of her voice (base64 PCM16 mono); one id per reply
//   {type:'audioEnd', id}          that reply's audio is all here
//   {type:'caption', who, text, done}  who: user | jarvis; text is the whole turn so far; done at the turn's end
//   {type:'interrupted'}           you cut in: stop playback now
//   {type:'toolCall', calls}       [{id, name, args}]; answer with respond()
//   {type:'toolCancel', ids}       Gemini dropped those calls (you cut in): abort them
//   {type:'error', reason, message}  reason: key | quota | network | dropped; the call is over
import { DEFAULT_LIVE_MODEL, supportsProactiveVideo } from './voicemode.mjs';

export const LIVE_IN_RATE = 16000;
export const LIVE_OUT_RATE = 24000;
const RETRIES = 3; // reconnects in a row with nothing heard back before giving up
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expiredHandle = (text) => /session (?:was )?(?:not found|expired)|sessionresumption.*(?:invalid|expired)/i.test(String(text ?? ''));
const anotherClient = (text) => /already connected to an existing client/i.test(String(text ?? ''));

// The real socket, loaded only when a call is made.
export const geminiConnect = (key, load = () => import('@google/genai')) => async (params) => {
  const { GoogleGenAI } = await load();
  return new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } }).live.connect(params);
};

/** Fetch Google's preset and already-created replicated Live voices, paging through the catalog. */
export async function listGeminiLiveVoices(key, { types = ['prebuilt', 'replicated'], load = () => import('@google/genai') } = {}) {
  const { GoogleGenAI } = await load();
  const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
  const voices = [], seen = new Set();
  let pageToken;
  // Google currently publishes over 2,000 presets. Six pages cover that catalog and leave room for future additions.
  for (let page = 0; page < 6; page++) {
    const result = await ai.voices.list({ type: types, page_size: 1000, ...(pageToken ? { page_token: pageToken } : {}) });
    for (const v of result.voices ?? []) {
      const id = v.id || v.key;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      voices.push({ id, name: v.display_name || id, type: String(v.type || 'prebuilt').toLowerCase(), language: v.language_code || '',
        accent: v.accent || '', gender: v.gender || '', description: v.description || '' });
    }
    pageToken = result.next_page_token;
    if (!pageToken) break;
  }
  return voices;
}

export function reasonFor(text) {
  const s = String(text ?? '');
  if (/api[ _-]?key|permission[ _-]?denied|unauthori[sz]ed|response: 40[13]\b/i.test(s)) return 'key';
  if (/quota|resource[ _-]?exhausted|rate[ -]?limit|\b429\b/i.test(s)) return 'quota';
  return null;
}

const b64 = (x) => (typeof x === 'string' ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length).toString('base64'));
/** A value, or a function returning it (read each time). */
export const val = (x) => (typeof x === 'function' ? x() : x);

/** Automatic VAD tuning {start, end: 'high'|'low', prefixPaddingMs, silenceDurationMs} as setup fields; unset or bad fields are left to the server defaults. */
export function vadConfig(vad) {
  if (!vad || typeof vad !== 'object') return {};
  const out = {};
  if (vad.start === 'high' || vad.start === 'low') out.startOfSpeechSensitivity = `START_SENSITIVITY_${vad.start.toUpperCase()}`;
  if (vad.end === 'high' || vad.end === 'low') out.endOfSpeechSensitivity = `END_SENSITIVITY_${vad.end.toUpperCase()}`;
  if (Number.isFinite(vad.prefixPaddingMs) && vad.prefixPaddingMs >= 0) out.prefixPaddingMs = Math.round(vad.prefixPaddingMs);
  if (Number.isFinite(vad.silenceDurationMs) && vad.silenceDurationMs >= 0) out.silenceDurationMs = Math.round(vad.silenceDurationMs);
  return out;
}

/**
 * key, systemInstruction and tools may be values or functions (read again on every connect, so a reconnect gets
 * fresh context). connect defaults to the real Gemini socket for the key. vad: optional automatic-VAD tuning
 * (see vadConfig); proactiveVideo (Gemini 4 Live and Gemini Live 1) lets the model speak up on screen changes.
 */
export function createLive({ emit, key, model = DEFAULT_LIVE_MODEL, voice, systemInstruction = '', tools, connect, thinking = null, proactiveVideo = false, translation = null, vad = null }) {
  let session = null, gen = 0, handle = null, stopped = true, tries = 0;
  let turn = 0, audioOut = false, heard = '', said = '';
  let userTurn = true; // the next words heard start a new turn of theirs
  let inProgress = false; // Live can continue reasoning or run async tools after a spoken filler turn ends.
  const live = { state: 'closed', get inProgress() { return inProgress; } };
  const setState = (s) => { if (live.state !== s) { live.state = s; emit({ type: 'state', state: s }); } };
  // Hangs up: the session is closed and anything still arriving from it is ignored.
  const hangUp = () => {
    stopped = true; gen++; inProgress = false;
    try { session?.close(); } catch {}
    session = null;
  };
  const fail = (reason, message) => {
    hangUp();
    emit({ type: 'error', reason, message: String(message || reason) });
    setState('closed');
  };
  const flushTurn = () => {
    if (heard) emit({ type: 'caption', who: 'user', text: heard, done: true });
    if (said) emit({ type: 'caption', who: 'jarvis', text: said, done: true });
    if (audioOut) emit({ type: 'audioEnd', id: `live-${turn}` });
    heard = said = ''; audioOut = false; turn++;
  };

  let sentSystem, sentTools;
  const config = () => {
    const system = val(systemInstruction), declarations = translation ? undefined : val(tools);
    sentSystem = system; sentTools = declarations;
    return {
      responseModalities: ['AUDIO'],
      ...(voice ? { speechConfig: { voiceConfig: /^voice(?:key)?_/i.test(voice) ? { voice } : { prebuiltVoiceConfig: { voiceName: voice } } } } : {}),
      ...(system ? { systemInstruction: system } : {}),
      ...(declarations ? { tools: declarations } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(translation ? {
        translationConfig: { targetLanguageCode: translation.targetLanguageCode, echoTargetLanguage: !!translation.echoTargetLanguage },
      } : {
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: handle ? { handle } : {},
        // Gemini 4 Live's (and Gemini Live 1's) default turn already includes all video, and proactive video requires
        // it, so it is set explicitly for those models rather than left to whatever the server default becomes.
        realtimeInputConfig: {
          automaticActivityDetection: { disabled: false, ...vadConfig(vad) },
          ...(supportsProactiveVideo(model) ? { turnCoverage: 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO' } : {}),
        },
        ...(thinking ? { thinkingConfig: { thinkingLevel: thinking.level || 'minimal', ...(thinking.summaries ? { includeThoughts: true } : {}) } } : {}),
        ...(proactiveVideo && supportsProactiveVideo(model) ? {
          // Screen text benefits from the highest Live video detail budget. Frames still stay within Gemini's 1 FPS cap.
          mediaResolution: 'MEDIA_RESOLUTION_HIGH',
          proactivity: { proactiveAudio: true, proactiveVideo: true },
        } : {}),
      }),
    };
  };

  function onMessage(m) {
    tries = 0;
    const c = m.serverContent;
    const status = m.interactionStatus ?? m.interaction_status ?? c?.interactionStatus ?? c?.interaction_status;
    if (status === 'IN_PROGRESS' && !inProgress) {
      inProgress = true;
      emit({ type: 'interactionStatus', status: 'IN_PROGRESS' });
    } else if (status === 'IDLE' && inProgress) {
      inProgress = false;
      emit({ type: 'interactionStatus', status: 'IDLE' });
    }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) { open(!!handle); return; }
    if (userTurn && (c?.inputTranscription?.text || c?.interimInputTranscription?.text)) { userTurn = false; emit({ type: 'turn' }); }
    if (m.toolCall) {
      setState('thinking');
      emit({ type: 'toolCall', calls: (m.toolCall.functionCalls ?? []).map(({ id, name, args }) => ({ id, name, args: args ?? {} })) });
    }
    if (m.toolCallCancellation) emit({ type: 'toolCancel', ids: m.toolCallCancellation.ids ?? [] });
    if (!c) {
      if (status === 'IDLE') { flushTurn(); userTurn = true; setState('listening'); }
      return;
    }
    if (c.interrupted) {
      inProgress = false;
      emit({ type: 'interrupted' });
      audioOut = false; said = ''; turn++;
      setState('listening');
    }
    if (c.interimInputTranscription?.text) {
      emit({ type: 'caption', who: 'user', text: heard + c.interimInputTranscription.text, done: false, interim: true });
    }
    if (c.inputTranscription?.text) {
      heard += c.inputTranscription.text;
      emit({ type: 'caption', who: 'user', text: heard, done: false });
    }
    for (const p of c.modelTurn?.parts ?? []) {
      // Thought summaries are insight for the panel, never spoken aloud.
      if (p.thought) {
        if (p.text) emit({ type: 'thought', text: p.text });
        if (live.state === 'listening') setState('thinking');
        continue;
      }
      const d = p.inlineData;
      if (!d?.data || !/^audio\//.test(d.mimeType ?? '')) continue;
      audioOut = true;
      setState('speaking');
      emit({ type: 'audio', id: `live-${turn}`, rate: Number(d.mimeType.match(/rate=(\d+)/)?.[1]) || LIVE_OUT_RATE, pcm: d.data });
    }
    // Thinking starts with her first output that isn't already her voice (or a tool call), never while they still talk.
    if (live.state === 'listening' && (inProgress || c.modelTurn?.parts?.length || c.outputTranscription?.text)) setState('thinking');
    if (c.outputTranscription?.text) {
      said += c.outputTranscription.text;
      emit({ type: 'caption', who: 'jarvis', text: said, done: false });
    }
    if (c.turnComplete) {
      flushTurn();
      if (inProgress) setState('thinking');
      else { userTurn = true; setState('listening'); }
    } else if (status === 'IDLE') {
      flushTurn();
      userTurn = true;
      setState('listening');
    }
  }

  function onClose(e) {
    const why = reasonFor(e?.reason);
    if (why) return fail(why, e.reason);
    if (!handle) return fail('dropped', e?.reason || `The Live call closed (code ${e?.code ?? '?'})`);
    open(true);
  }

  // Opens a connection (a resumption when resuming); the one before it, if any, is hung up and ignored from then on.
  async function open(resuming) {
    if (resuming && ++tries > RETRIES) return fail('dropped', 'The Live call kept dropping');
    const g = ++gen, old = session;
    let ready = false; // until connect() returns, a failure comes back as its error, not as a close
    session = null;
    try { old?.close(); } catch {}
    // The server can briefly keep the old socket attached to the handle after goAway.
    if (resuming) {
      await delay(250 * tries);
      if (g !== gen || stopped) return;
    }
    if (!resuming) setState('connecting');
    const k = val(key);
    if (!k) return fail('key', 'No Gemini key: add one on the keys card');
    try {
      const s = await (connect ?? geminiConnect(k))({
        model,
        config: config(),
        callbacks: {
          onmessage: (m) => { if (g === gen && !stopped) onMessage(m); },
          onerror: () => {}, // a close always follows; that's where it's handled
          onclose: (e) => { if (ready && g === gen && !stopped) onClose(e); },
        },
      });
      if (g !== gen || stopped) { try { s.close(); } catch {} return; }
      session = s; ready = true;
      setState('listening');
    } catch (err) {
      if (g !== gen || stopped) return;
      const message = err?.message ?? String(err);
      if (resuming && handle && expiredHandle(message)) {
        // A stale handle must not kill a new call. Start a clean Live session once.
        handle = null;
        tries = 0;
        return open(false);
      }
      if (resuming && anotherClient(message) && tries < RETRIES) return open(true);
      fail(reasonFor(message) ?? 'network', message);
    }
  }

  const send = (fn, m) => { if (session && !stopped) session[fn](m); };
  return Object.assign(live, {
    async start() {
      if (!stopped) return;
      stopped = false; handle = null; tries = 0; userTurn = true;
      await open(false);
    },
    stop() {
      if (stopped) return;
      hangUp();
      setState('closed');
    },
    /** Mic audio: 16 kHz 16-bit mono PCM, as bytes or base64. */
    pushAudio(pcm) { send('sendRealtimeInput', { audio: { data: b64(pcm), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } }); },
    /** The mic stream paused (off for over a second): flushes the audio cached server-side instead of it landing in the next turn. */
    endAudioStream() { send('sendRealtimeInput', { audioStreamEnd: true }); },
    /** One picture (a screenshot or a crop) into the call. */
    pushImage(data, mimeType = 'image/png') { send('sendRealtimeInput', { video: { data: b64(data), mimeType } }); },
    /** A line of text for her to take in and answer (e.g. a background agent's news). */
    pushNote(text) { send('sendRealtimeInput', { text: String(text) }); },
    /** Tool results: [{id, name, response}] with the ids from toolCall. */
    respond(functionResponses) { send('sendToolResponse', { functionResponses }); },
    /** Refresh system instructions or tools at a turn boundary when the app context changed. */
    refreshContext() {
      if (!session || stopped || translation) return;
      const system = val(systemInstruction), declarations = val(tools), update = {};
      if (JSON.stringify(system) !== JSON.stringify(sentSystem)) { update.systemInstruction = system; sentSystem = system; }
      if (JSON.stringify(declarations) !== JSON.stringify(sentTools)) { update.tools = declarations; sentTools = declarations; }
      if (Object.keys(update).length) session.sendContextUpdate(update);
    },
  });
}
