// Jarvis for Android — exact PC LED-panel UI & shared backend engine (no PC required).
// Supports Gemini 4 Live, Gemini Live 1, Gemini Live Duplex 1, Live Translate, and Classic multi-turn tool chat,
// plus native Android accessibility/screen control and every PC app-level feature (Flows, Facts/Reminders,
// Timers, Snippets, Moments, Undo, Privacy Guard, Second Brain notes, Live Meter, and all 6 animated looks).
import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  DEFAULT_CONFIG, LEGACY_KEY_STORAGE, emptyData, exportBundle, importBundle, loadData, safeStorage, saveData,
} from './backend/store.js';
import {
  LIVE_MODEL_CHOICES, LIVE_VOICES, LOOKS, LOOK_DEFAULT_VOICE, LOOK_QUIPS,
  createAppBackend, formatRemaining, isDuplexModel, isInteractionsModel, supportsProactiveVideo,
} from './backend/features.js';
import { TOOL_DEFS, createToolExecutor } from './backend/tools.js';
import { IN_RATE, OUT_RATE, b64, createEngine, unb64 } from './backend/transports.js';
import { createAvatarHost } from './avatar.js';

const Device = registerPlugin('JarvisDevice');
const native = Capacitor.isNativePlatform();
const $ = (id) => document.getElementById(id);
const REDUCED_MQ = window.matchMedia('(prefers-reduced-motion: reduce)');

const PAGES = [
  ['home', 'Home'],
  ['memory', 'Memory'],
  ['abilities', 'Abilities'],
  ['model', 'Model'],
  ['appearance', 'Appearance'],
  ['speaking', 'Speaking'],
  ['listening', 'Listening'],
  ['general', 'General'],
  ['secondbrain', 'Second brain'],
  ['whatsnew', "What's new"],
];

const PIX = {
  tick: [[0, 3], [1, 4], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1]],
  x: [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [6, 0], [5, 1], [4, 2], [2, 4], [1, 5], [0, 6]],
};
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'on') for (const [ev, f] of Object.entries(v)) n.addEventListener(ev, f);
    else if (k.startsWith('aria-') || k === 'role' || k.startsWith('data-') || k === 'hidden') {
      if (v === true && k === 'hidden') n.hidden = true;
      else if (k === 'hidden') n.setAttribute('hidden', String(v));
      else n.setAttribute(k, String(v));
    } else n[k] = v;
  }
  n.append(...kids.flat().filter((c) => c != null && c !== false));
  return n;
};

let appVersion = '0.2.14';
let data = emptyData();
let apiKey = safeStorage.get(LEGACY_KEY_STORAGE) || '';
let pcBridgeToken = safeStorage.get('jarvis-pc-bridge-token') || '';
let pcBridgeOut = '';
let pcAskText = '';
let showPcToken = false;
let pcFeed = [];
let pcChatBusy = false;
let activePage = 'home';
let memoryTab = 'flows';
let searchQ = '';
let selectedNoteId = null;
let noteDraft = { title: '', body: '', tags: '' };
let armedKey = null, armTimer = 0;
let whatsNewData = null;
let accStatus = { enabled: false, notificationsEnabled: false };
let sysAccess = { overlay: false, overlayRunning: false, accessibility: false, notifications: false, writeSettings: false, usageStats: false, writeSecureSettings: false, dump: false, adbCommands: '' };
let devInfo = null;
let netInfo = null;
let volInfo = { percent: 50, ringer: 'normal' };
let brightInfo = { percent: 50, canWrite: false };
let torchOn = false;
let shellCmd = 'uname -a; df -h /data; getprop ro.build.version.release';
let shellOut = '';
let shellBusy = false;
let showKey = false;
let pendingLiveTexts = [];
let chatLines = []; // { id, who: 'me'|'jarvis'|'tool'|'thought', text, bad?, segId? }
let lastMeter = null;
let micLevel = 0;
let muted = false;
let toastTimer = 0;
let quipTimer = 0;
let wakeLock = null;
let saveTimer = 0;

// Audio & video runtime state
let inCtx = null, outCtx = null, micStream = null, micNode = null, micMute = null;
let camStream = null, camTimer = null, camBusy = false;
let screenTimer = null, screenBusy = false, screenSawActive = false;
const audioSources = new Set();
let nextPlayAt = 0;

const isReduced = () => REDUCED_MQ.matches || !!data.config.reducedEffects;
const isEco = () => data.config.batterySaver !== false;
const FALLBACK_MODELS = ['gemini-live-1', 'gemini-4-live', 'gemini-live-duplex-1'];
const SHORT_MODEL = {
  'gemini-4-live': '4 Live',
  'gemini-live-1': 'Live 1',
  'gemini-live-duplex-1': 'Duplex',
  'gemini-4-live-translate': 'Translate',
};
const cooldownLeftMs = (id) => Math.max(0, (Number(data.config.modelCooldowns?.[id]) || 0) - Date.now());
const fmtCooldown = (ms) => {
  const s = Math.ceil(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};
const pickHealthyModel = (exclude = new Set()) => {
  const order = FALLBACK_MODELS.filter((m) => !exclude.has(m));
  return order.find((m) => cooldownLeftMs(m) === 0) || null;
};
let quotaTriedModels = new Set();
let lastMicBarAt = 0;
let lastCamSig = '';
let lastVoiceAt = 0;
let reusableSilentBuf = null;
let reusablePcmBuf = null;

const avatarHost = createAvatarHost({ isReduced, isEco, isActive: () => engine?.isActive });
const headerAvatar = avatarHost.mount($('avatar'), 84, 62, { look: 'jarvis', y: 0.55 });
const lookTilesMap = new Map();

function toast(text, ms = 2400) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function quip(text, secs = 2.6) {
  const q = $('saying'), b = $('by');
  clearTimeout(quipTimer);
  q.textContent = text;
  q.classList.add('on');
  b.classList.add('quiet');
  quipTimer = setTimeout(() => { q.classList.remove('on'); b.classList.remove('quiet'); }, secs * 1000);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveData(data, { native }), 180);
}

let lastOverlayState = '', lastOverlayCap = '', lastOverlayPushAt = 0;
let lastFrameSig = '';
let chatRaf = 0;
function pushOverlayThrottled(state, caption = null) {
  if (!native || !sysAccess.overlayRunning) return;
  const now = Date.now();
  const st = state === 'on' ? 'listening' : state;
  const cap = caption != null ? caption.slice(0, 120) : lastOverlayCap;
  if (st === lastOverlayState && cap === lastOverlayCap) return;
  if (st === lastOverlayState && now - lastOverlayPushAt < 400) return;
  lastOverlayState = st;
  lastOverlayCap = cap;
  lastOverlayPushAt = now;
  Device.updateOverlay({ state: st, caption: cap }).catch(() => {});
}
function setStatus(text, state = 'idle') {
  const led = $('led');
  const by = $('by');
  if (by.textContent !== text) by.textContent = text;
  by.classList.toggle('err', state === 'error');
  led.className = 'led' + (state === 'listening' || state === 'speaking' || state === 'on' ? ' on' : state === 'thinking' ? ' busy' : '');
  if (headerAvatar) {
    headerAvatar.pose = state === 'thinking' ? 'think' : state === 'error' ? 'concerned' : state === 'speaking' ? 'talk' : state === 'listening' ? 'listen' : null;
  }
  // Overlay shows listening/thinking state + ephemeral captions only (no "Speaking · ..." status text).
  const ovState = state === 'speaking' ? 'listening' : state;
  const ovCap = state === 'listening' ? 'Listening…' : state === 'idle' ? '' : null;
  pushOverlayThrottled(ovState, ovCap);
}

const modelLabel = () => {
  const c = data.config;
  const active = engine?.isActive && engine?.activeModel ? engine.activeModel : c.liveModel;
  if (active === 'gemini-4-live-translate') return 'Live Translate';
  return LIVE_MODEL_CHOICES.find((m) => m.id === active)?.name || active;
};

function syncHeader() {
  const c = data.config;
  const lookName = LOOKS.find(([id]) => id === c.look)?.[1] || 'JARVIS';
  $('title').textContent = lookName;
  $('drawer-title').textContent = lookName;
  $('ver').textContent = `v${appVersion}`;
  $('frame').classList.toggle('no-fx', isReduced());
  $('frame').classList.toggle('eco', isEco());
  avatarHost?.wake?.();
  headerAvatar?.setLook(c.look);
  headerAvatar?.setForm(c.size);
  const callBtn = $('head-call');
  if (engine.isActive) {
    callBtn.textContent = 'Hang up';
    callBtn.className = 'px btn danger mini head-call';
  } else {
    callBtn.textContent = 'Call';
    callBtn.className = 'px btn primary mini head-call';
  }
  if (!engine.isActive) {
    setStatus(apiKey ? `Ready · ${modelLabel()}` : `Add Gemini key on Model · ${modelLabel()}`, 'idle');
  }
}

const backend = createAppBackend({
  getData: () => data,
  save: scheduleSave,
  onChange: () => {
    if (activePage !== 'secondbrain' && activePage !== 'model') renderCurrent();
    else updateTimersStrip();
  },
  onTimerDone: (t) => {
    toast(`Timer done: ${t.label}`, 4000);
    headerAvatar?.act('remind');
    quip(`Time's up: ${t.label}`);
    try { navigator.vibrate?.([180, 90, 180]); } catch {}
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.speak(new SpeechSynthesisUtterance(`Timer finished: ${t.label}.`)); } catch {}
    }
    renderCurrent();
  },
});

const toolExec = createToolExecutor({
  Device,
  native,
  backend,
  pushFrame: (d, m) => engine.pushFrame(d, m),
  getVersion: () => appVersion,
  getPcBridgeToken: () => pcBridgeToken,
  onSettingChange: (k, v) => {
    if (k === 'look') { headerAvatar?.act('wave'); quip(LOOK_QUIPS[v] || 'Ready.'); }
    syncHeader();
    renderCurrent();
  },
});

function addChat(who, text, { segId = null, append = false, bad = false } = {}) {
  if (segId) {
    const existing = chatLines.find((l) => l.segId === segId && l.who === who);
    if (existing) {
      existing.text = append ? existing.text + text : text;
      updateChatDom(existing.id);
      return;
    }
  } else if (append && chatLines.length && chatLines[chatLines.length - 1].who === who && !chatLines[chatLines.length - 1].done) {
    const tail = chatLines[chatLines.length - 1];
    tail.text += text;
    updateChatDom(tail.id);
    return;
  }
  // Segmented live transcripts (gemini-live-1 / duplex) stay open until captionDone -> finalizeChat().
  chatLines.push({ id: Math.random().toString(36).slice(2), who, text, segId, bad, done: segId ? false : !append });
  if (chatLines.length > 160) chatLines = chatLines.slice(-160);
  updateChatDom();
}

function finalizeChat(who = null, segId = null) {
  // Iterate forward so user turns always persist before Jarvis replies in conversation history.
  for (let i = 0; i < chatLines.length; i++) {
    const l = chatLines[i];
    if ((!who || l.who === who) && (!segId || l.segId === segId) && !l.done) {
      l.done = true;
      if ((l.who === 'me' || l.who === 'jarvis') && l.text.trim()) {
        backend.addConvo('live', l.who, l.text.trim());
        if (l.who === 'me') backend.flows.recordStatement(l.text.trim(), 'live');
      }
    }
  }
}

let assistantSpeakingUntil = 0;
let headsetConnected = false;
let audioRoute = 'speaker';
let audioRouteTimer = null;
let nativeMicSub = null;
let nativeAecLoaded = false;
let nativeAecActive = false;

async function refreshAudioRoute() {
  if (!native) return;
  try {
    const r = await Device.audioOutputInfo();
    headsetConnected = !!r?.headset;
    audioRoute = r?.route || 'speaker';
  } catch {}
}

function stopPlayback() {
  assistantSpeakingUntil = 0;
  if (native) Device.stopAudio().catch(() => {});
  for (const s of audioSources) { try { s.stop(); } catch {} }
  audioSources.clear();
  nextPlayAt = 0;
}

function playPcm(pcmB64, rate = OUT_RATE) {
  const approxBytes = Math.floor((pcmB64.length * 3) / 4);
  const durMs = Math.max(0, (approxBytes / 2 / rate) * 1000);
  assistantSpeakingUntil = Math.max(Date.now(), assistantSpeakingUntil) + durMs;
  const mode = data.config.audioMode === 'assistant' ? 'assistant' : 'comm';
  if (native) {
    // Native Android AudioTrack: 'comm' (exact Google Gemini Live hardware AEC) or 'assistant' (MODE_NORMAL + AEC3).
    Device.playPcm({ data: pcmB64, rate, mode }).catch(() => {});
    return;
  }
  if (!outCtx) return;
  if (outCtx.state === 'suspended') outCtx.resume().catch(() => {});
  const bytes = unb64(pcmB64);
  const n = Math.floor(bytes.length / 2);
  if (n <= 0) return;
  const buf = outCtx.createBuffer(1, n, rate);
  const ch = buf.getChannelData(0);
  const v = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) ch[i] = v.getInt16(i * 2, true) / 0x7fff;
  const src = outCtx.createBufferSource();
  src.buffer = buf;
  src.connect(outCtx.destination);
  const at = Math.max(outCtx.currentTime, nextPlayAt);
  src.start(at);
  nextPlayAt = at + buf.duration;
  audioSources.add(src);
  src.onended = () => audioSources.delete(src);
}

const engine = createEngine({
  backend,
  execTool: (name, args) => toolExec.execute(name, args),
  getKey: () => apiKey.trim(),
  getVersion: () => appVersion,
  onEvent(e) {
    switch (e.type) {
      case 'status':
        setStatus(e.text, e.state);
        break;
      case 'connected':
        quotaTriedModels.clear();
        setStatus(`Listening · ${modelLabel()}`, 'listening');
        backend.logActivity('did', `Live call started (${e.model})`);
        if (pendingLiveTexts.length) {
          const queued = pendingLiveTexts.splice(0);
          for (const q of queued) {
            if (!engine.sendLiveText(q)) toast('Could not send text on this Live model.', 2600);
          }
        }
        syncHeader();
        if (activePage === 'home') renderHome();
        break;
      case 'audio':
        playPcm(e.pcm, e.rate);
        setStatus(`Speaking · ${modelLabel()}`, 'speaking');
        break;
      case 'interrupted':
        stopPlayback();
        finalizeChat('jarvis');
        setStatus(`Listening · ${modelLabel()}`, 'listening');
        break;
      case 'caption':
        addChat(e.who, e.text, { segId: e.segId || null, append: !!e.append });
        if (e.who === 'jarvis' && e.text) pushOverlayThrottled('listening', e.text);
        break;
      case 'captionDone':
        addChat(e.who, e.text, { segId: e.segId || null, append: false });
        finalizeChat(e.who, e.segId || null);
        break;
      case 'thought':
        addChat('thought', e.text);
        break;
      case 'tool':
        addChat('tool', `Running ${e.name}…`);
        setStatus(`Working: ${e.name}`, 'thinking');
        break;
      case 'toolEnd':
        addChat('tool', `${e.ok ? '✓' : '✕'} ${e.name}: ${e.output}`, { bad: !e.ok });
        break;
      case 'turnDone':
        finalizeChat();
        setStatus(e.busy ? 'Thinking…' : `Listening · ${modelLabel()}`, e.busy ? 'thinking' : 'listening');
        break;
      case 'meter':
        lastMeter = e.snap;
        updateMeterDom();
        break;
      case 'error':
        teardownMedia();
        releaseWakeLock();
        if (e.reason === 'quota' && e.model) {
          data.config.modelCooldowns = data.config.modelCooldowns || {};
          data.config.modelCooldowns[e.model] = Date.now() + (Number(e.retryAfterMs) || 65_000);
          scheduleSave();
          quotaTriedModels.add(e.model);
          if (data.config.autoSwitchModel !== false) {
            const next = pickHealthyModel(quotaTriedModels);
            if (next) {
              const fromName = SHORT_MODEL[e.model] || e.model;
              const toName = SHORT_MODEL[next] || next;
              data.config.liveModel = next;
              scheduleSave();
              toast(`${fromName} hit rate limit (${fmtCooldown(e.retryAfterMs || 65_000)}) — switching to ${toName}…`, 3400);
              syncHeader();
              if (activePage === 'home' || activePage === 'model') renderCurrent();
              setTimeout(() => { startCall({ modelOverride: next, micOptional: pendingLiveTexts.length > 0 }); }, 200);
              break;
            }
          }
          const soonest = Math.min(...FALLBACK_MODELS.map((m) => cooldownLeftMs(m)).filter((x) => x > 0));
          const waitHint = Number.isFinite(soonest) ? ` Next ready in ${fmtCooldown(soonest)}.` : '';
          pendingLiveTexts = [];
          setStatus(`All Live models rate-limited.${waitHint}`, 'error');
          toast(`All Live models on cooldown.${waitHint}`, 4200);
          syncHeader();
          if (activePage === 'home' || activePage === 'model') renderCurrent();
          break;
        }
        pendingLiveTexts = [];
        setStatus(e.message, 'error');
        toast(e.message, 3800);
        syncHeader();
        if (activePage === 'home') renderHome();
        break;
      case 'closed':
        lastMeter = e.snap || lastMeter;
        teardownMedia();
        releaseWakeLock();
        finalizeChat();
        setStatus(`Ready · ${modelLabel()}`, 'idle');
        syncHeader();
        if (activePage === 'home') renderHome();
        break;
    }
  },
});

// ---- Audio / Camera / Screen / WakeLock ----
function downsample(input, fromRate, toRate) {
  if (!fromRate || fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.round((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}

function pcm16(floats) {
  const b = new Uint8Array(floats.length * 2), v = new DataView(b.buffer);
  for (let i = 0; i < floats.length; i++) v.setInt16(i * 2, Math.max(-1, Math.min(1, floats[i])) * 0x7fff, true);
  return b;
}

async function acquireWakeLock() {
  if (!data.config.keepAwake || !('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
function releaseWakeLock() {
  try { wakeLock?.release?.(); } catch {}
  wakeLock = null;
}

async function startMic() {
  if (native) {
    // Google-style non-call full-duplex capture:
    // Native AudioRecord(MIC, 16 kHz) + WebRTC AEC3 fed directly with AudioTrack(USAGE_ASSISTANT) render frames.
    // Keeps AudioManager in MODE_NORMAL (zero Samsung Call Mode) while cancelling speaker echo mathematically.
    const mode = data.config.audioMode === 'assistant' ? 'assistant' : 'comm';
    await Device.setAssistantAudioMode({ mode }).catch(() => {});
    await refreshAudioRoute();
    clearInterval(audioRouteTimer);
    audioRouteTimer = setInterval(refreshAudioRoute, 3000);
    reusableSilentBuf = new Uint8Array(640 * 2); // 40 ms @ 16 kHz PCM16
    if (nativeMicSub) { try { await nativeMicSub.remove(); } catch {} nativeMicSub = null; }
    nativeMicSub = await Device.addListener('micPcm', (ev) => {
      if (!ev?.data) return;
      const rms = Number(ev.rms) || 0;
      nativeAecActive = !!ev.aecActive;
      const erleDb = Number(ev.erleDb) || 0;
      const evMode = ev.audioMode || mode;
      micLevel = Math.min(100, Math.round(rms * 380));
      const now = Date.now();
      if (!document.hidden && activePage === 'listening' && now - lastMicBarAt >= 100) {
        lastMicBarAt = now;
        updateMicBar();
      }
      if (muted || !engine.isOpen) return;
      const isDuplex = isDuplexModel(engine.activeModel || data.config.liveModel);
      const speaking = !!ev.speaking || now < assistantSpeakingUntil + 250;
      // In 'comm' mode (exact Google Gemini Live method), hardware AEC cancels speaker echo cleanly.
      // In 'assistant' (MODE_NORMAL) mode, safety-mute speaker bleed whenever software AEC3 ERLE < 6 dB.
      const needMute = speaking && (
        data.config.bargeIn === false ||
        (!headsetConnected && evMode !== 'comm' && (!nativeAecActive || erleDb < 6)) ||
        (!headsetConnected && evMode === 'comm' && !nativeAecActive)
      );
      if (needMute) {
        if (!isDuplex) engine.pushAudio(reusableSilentBuf);
        return;
      }
      const gate = (Number(data.config.noiseGate) || 0) * 0.12;
      if (gate > 0 && micLevel < gate) {
        if (!isDuplex) engine.pushAudio(reusableSilentBuf);
        return;
      }
      lastVoiceAt = now;
      engine.pushAudioB64(ev.data, 1280);
    });
    const st = await Device.startAudioCapture({ mode });
    nativeAecLoaded = !!st?.aecLoaded;
    nativeAecActive = !!st?.aecActive;
    lastVoiceAt = Date.now();
    return;
  }
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  inCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: IN_RATE });
  await inCtx.resume();
  const src = inCtx.createMediaStreamSource(micStream);
  micMute = inCtx.createGain();
  micMute.gain.value = 0;
  const actualRate = inCtx.sampleRate || IN_RATE;
  // Low-latency mic buffer: 64 ms at 16 kHz (1024), 42 ms at 48 kHz (2048).
  const bufSize = actualRate >= 32000 ? 2048 : 1024;
  micNode = inCtx.createScriptProcessor(bufSize, 1, 1);
  src.connect(micNode);
  micNode.connect(micMute);
  micMute.connect(inCtx.destination);
  const targetLen = actualRate === IN_RATE ? bufSize : Math.max(1, Math.floor(bufSize / (actualRate / IN_RATE)));
  reusableSilentBuf = new Uint8Array(targetLen * 2);
  reusablePcmBuf = new Uint8Array(targetLen * 2);
  lastVoiceAt = Date.now();
  micNode.onaudioprocess = (e) => {
    const raw = e.inputBuffer.getChannelData(0);
    let sq = 0;
    for (let i = 0; i < raw.length; i++) sq += raw[i] * raw[i];
    const rms = Math.sqrt(sq / raw.length);
    micLevel = Math.min(100, Math.round(rms * 380));
    const now = Date.now();
    if (!document.hidden && activePage === 'listening' && now - lastMicBarAt >= 100) {
      lastMicBarAt = now;
      updateMicBar();
    }
    if (muted || !engine.isOpen) return;
    const isDuplex = isDuplexModel(engine.activeModel || data.config.liveModel);
    // Gentle noise-gate scale: normal arm's-length phone speech is rms 0.008–0.025 (micLevel 3–10).
    const gate = (Number(data.config.noiseGate) || 0) * 0.12;
    if (gate > 0 && micLevel < gate) {
      if (!isDuplex) engine.pushAudio(reusableSilentBuf);
      return;
    }
    lastVoiceAt = now;
    const samples = actualRate === IN_RATE ? raw : downsample(raw, actualRate, IN_RATE);
    if (samples.length * 2 === reusablePcmBuf.length) {
      const view = new DataView(reusablePcmBuf.buffer);
      for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
      engine.pushAudio(reusablePcmBuf);
    } else {
      engine.pushAudio(pcm16(samples));
    }
  };
}

function stopCamera() {
  clearInterval(camTimer); camTimer = null; camBusy = false;
  camStream?.getTracks().forEach((t) => t.stop()); camStream = null;
  const v = $('cam'); v.srcObject = null; v.hidden = true;
}

async function startCamera() {
  stopCamera();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } },
    audio: false,
  });
  if (!engine.isActive || !data.config.camera) { stream.getTracks().forEach((t) => t.stop()); return; }
  camStream = stream;
  const v = $('cam'); v.srcObject = stream; v.hidden = false;
  await v.play().catch(() => {});
  const cv = document.createElement('canvas');
  lastCamSig = '';
  const camMs = isEco() ? 2000 : 1000;
  camTimer = setInterval(async () => {
    if (!engine.isOpen || camBusy || document.hidden || v.readyState < 2) return;
    camBusy = true;
    try {
      const vw = v.videoWidth || 640, vh = v.videoHeight || 480;
      const scale = Math.min(1, 512 / Math.max(vw, vh));
      cv.width = Math.max(1, Math.round(vw * scale));
      cv.height = Math.max(1, Math.round(vh * scale));
      cv.getContext('2d')?.drawImage(v, 0, 0, cv.width, cv.height);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', isEco() ? 0.62 : 0.7));
      if (blob && engine.isOpen) {
        const d = b64(new Uint8Array(await blob.arrayBuffer()));
        const sig = `${d.length}:${d.slice(0, 24)}:${d.slice(-24)}`;
        if (sig === lastCamSig) { engine.noteFrameSkipped(); return; }
        lastCamSig = sig;
        engine.pushFrame(d, 'image/jpeg');
      }
    } catch {} finally { camBusy = false; }
  }, camMs);
}

function stopScreen(stopNative = true) {
  clearInterval(screenTimer); screenTimer = null; screenBusy = false; screenSawActive = false; lastFrameSig = '';
  if (native && stopNative) Device.stopScreenCapture().catch(() => {});
}

async function startScreen() {
  if (!native) { toast('Screen sharing needs the Android app.'); return; }
  stopScreen(false);
  await Device.requestScreenCapture();
  screenSawActive = false;
  screenTimer = setInterval(async () => {
    if (screenBusy) return;
    screenBusy = true;
    try {
      const st = await Device.screenCaptureStatus();
      if (st.active) screenSawActive = true;
      else if (st.error || screenSawActive) {
        stopScreen(false);
        data.config.screen = false;
        scheduleSave();
        toast(st.error ? `Screen stopped: ${st.error}` : 'Screen sharing stopped.');
        if (activePage === 'home' || activePage === 'speaking') renderCurrent();
        return;
      }
      if (engine.isOpen && st.hasFrame) {
        const guard = await toolExec.checkScreenPrivacy({ light: true });
        if (guard.blocked) { engine.noteFrameSkipped(); return; }
        const f = await Device.grabFrame();
        // Skip duplicate unchanged frames (length + head/mid/tail sample) so mobile bandwidth & Live tokens stay fast.
        const d = f.data || '';
        const sig = `${d.length}:${d.slice(0, 32)}:${d.slice(d.length >> 1, (d.length >> 1) + 32)}:${d.slice(-32)}`;
        if (sig === lastFrameSig) { engine.noteFrameSkipped(); return; }
        lastFrameSig = sig;
        engine.pushFrame(d, f.mimeType);
      }
    } catch {} finally { screenBusy = false; }
  }, 1000);
}

function teardownMedia() {
  clearInterval(audioRouteTimer); audioRouteTimer = null;
  if (nativeMicSub) { try { nativeMicSub.remove(); } catch {} nativeMicSub = null; }
  nativeAecActive = false;
  if (native) {
    Device.stopAudioCapture().catch(() => {});
    Device.stopCallService().catch(() => {});
    if (data.config.backgroundWake) Device.resumeWakeService().catch(() => {});
  }
  micStream?.getTracks().forEach((t) => t.stop()); micStream = null;
  if (micNode) { micNode.onaudioprocess = null; try { micNode.disconnect(); } catch {} micNode = null; }
  if (micMute) { try { micMute.disconnect(); } catch {} micMute = null; }
  if (inCtx) { const c = inCtx; inCtx = null; c.close().catch(() => {}); }
  stopCamera(); stopScreen(); stopPlayback();
  if (native) Device.releaseAudio().catch(() => {});
  micLevel = 0; updateMicBar();
}

async function startCall({ modelOverride = null, micOptional = false } = {}) {
  if (engine.isActive) return;
  if (!apiKey.trim()) {
    toast('Add your Gemini API key on Model first.');
    goPage('model');
    return;
  }
  data.config.voiceMode = 'live';
  scheduleSave();
  setStatus('Requesting permissions…', 'thinking');
  let micReady = true;
  if (native) {
    try {
      const st = await Device.ensureMediaPermissions({ camera: !!data.config.camera });
      if (!st.microphone) {
        if (!micOptional) { setStatus('Microphone permission denied.', 'error'); return; }
        micReady = false;
      }
      if (data.config.camera && !st.camera) data.config.camera = false;
    } catch (e) {
      if (!micOptional) { setStatus(`Permission error: ${e?.message || e}`, 'error'); return; }
      micReady = false;
    }
  }
  if (!native) {
    outCtx ||= new (window.AudioContext || window.webkitAudioContext)({ sampleRate: OUT_RATE });
    await outCtx.resume().catch(() => {});
  }
  if (native && micReady) {
    // Pause background "Hey Jarvis" wake listener first so Live call gets exclusive mic access.
    try { await Device.pauseWakeService(); } catch {}
    // Start foreground microphone service BEFORE opening mic so Android 14+ keeps the mic alive in background.
    try { await Device.startCallService(); } catch {}
  }
  if (micReady) {
    try { await startMic(); } catch {
      if (native) {
    Device.stopCallService().catch(() => {});
    if (data.config.backgroundWake) Device.resumeWakeService().catch(() => {});
  }
      if (!micOptional) { setStatus('Microphone access required.', 'error'); return; }
    }
  }
  await acquireWakeLock();
  await engine.startLive({ modelOverride });
  if (data.config.camera && engine.isActive) startCamera().catch(() => { data.config.camera = false; });
  if (data.config.screen && native && engine.isActive) startScreen().catch(() => { data.config.screen = false; });
  syncHeader();
  if (activePage === 'home') renderHome();
}

function hangUpCall() {
  pendingLiveTexts = [];
  engine.hangUp(true);
  teardownMedia();
  releaseWakeLock();
  syncHeader();
}

async function sendTextMessage(text) {
  const clean = text.trim();
  if (!clean) return;
  if (!apiKey.trim()) {
    toast('Add your Gemini API key on Model first.');
    goPage('model');
    return;
  }
  addChat('me', clean);
  backend.addConvo('live', 'me', clean);
  backend.flows.recordStatement(clean, 'live');
  backend.logActivity('ask', clean);

  // Live-only: no Classic chat fallback.
  if (engine.isOpen) {
    if (engine.sendLiveText(clean)) return;
    // Duplex 1 does not accept discrete mid-session text turns; switch cleanly to Gemini Live 1.
    toast('Switching to Gemini Live 1 for live text…', 2200);
    hangUpCall();
    pendingLiveTexts.push(clean);
    await startCall({ modelOverride: 'gemini-live-1', micOptional: true });
    return;
  }
  pendingLiveTexts.push(clean);
  if (engine.isConnecting) return;
  const textModel = isDuplexModel(data.config.liveModel) ? 'gemini-live-1' : null;
  await startCall({ modelOverride: textModel, micOptional: true });
}

// ---- Reusable PC components ----
const btn = (label, onclick, { kind = 'ghost', disabled = false, aria, cls = '' } = {}) =>
  el('button', { className: `px btn ${kind} ${cls}`.trim(), type: 'button', textContent: label, disabled, 'aria-label': aria, on: { click: onclick } });

const toggleRow = (label, hint, on, flip, k) => el('div', { className: 'setting' },
  el('span', { id: `lbl-${k}` }, label, hint ? el('small', { textContent: hint }) : null),
  el('button', {
    className: 'px switch', type: 'button', role: 'switch', 'aria-checked': String(!!on),
    'aria-labelledby': `lbl-${k}`, on: { click: flip },
  }));

const pixIcon = (name) => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('width', '14'); svg.setAttribute('height', '14');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('fill', 'currentColor');
  for (const [x, y] of PIX[name]) {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', x * 2); r.setAttribute('y', y * 2); r.setAttribute('width', 2); r.setAttribute('height', 2);
    svg.append(r);
  }
  return svg;
};

function armButton(label, yes, k, onConfirm, danger = true) {
  const isOn = armedKey === k;
  return el('button', {
    className: `link ${danger ? 'danger' : ''} arm`, type: 'button', 'aria-pressed': String(isOn),
    on: {
      click: () => {
        if (armedKey === k) { clearTimeout(armTimer); armedKey = null; onConfirm(); return; }
        clearTimeout(armTimer); armedKey = k; renderCurrent();
        armTimer = setTimeout(() => { if (armedKey === k) { armedKey = null; renderCurrent(); } }, 4000);
      },
    },
  }, el('span', { className: 'no', textContent: label, 'aria-hidden': 'true' }), el('span', { className: 'yes', textContent: yes, 'aria-hidden': 'true' }));
}

function iconArm(icon, k, aria, onConfirm) {
  const isOn = armedKey === k;
  return el('button', {
    className: `link ibtn${icon === 'x' ? ' danger' : ''}`, type: 'button', 'aria-pressed': String(isOn), 'aria-label': isOn ? `Confirm: ${aria}` : aria,
    on: {
      click: () => {
        if (armedKey === k) { clearTimeout(armTimer); armedKey = null; onConfirm(); return; }
        clearTimeout(armTimer); armedKey = k; renderCurrent();
        armTimer = setTimeout(() => { if (armedKey === k) { armedKey = null; renderCurrent(); } }, 4000);
      },
    },
  }, el('span', { className: 'no', 'aria-hidden': 'true' }, pixIcon(icon)), el('span', { className: 'yes', textContent: 'Confirm', 'aria-hidden': 'true' }));
}

const gHead = (title, desc, count = null) => el('div', { className: 'ghead' },
  el('h2', {}, title, count != null ? el('span', { className: 'n', textContent: String(count) }) : null),
  desc ? el('p', { textContent: desc }) : null);

const ago = (at) => {
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

// ---- Partial live DOM updaters (never blow away focused inputs) ----
let pendingChatRowId = null;
function updateChatDom(rowId = null) {
  if (rowId) pendingChatRowId = rowId;
  else pendingChatRowId = null;
  if (chatRaf) return;
  chatRaf = requestAnimationFrame(() => {
    const targetId = pendingChatRowId;
    pendingChatRowId = null;
    chatRaf = 0;
    const box = $('live-log');
    if (!box) return;
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 64;
    if (!chatLines.length) {
      box.replaceChildren(el('p', { className: 'empty', textContent: 'Tap Call or type below — always Live-to-Live, no Classic fallback.' }));
      return;
    }
    // Fast path: patch only the updated streaming row (even if an earlier segId updated during overlap).
    if (targetId && box.childElementCount === chatLines.length) {
      const line = chatLines.find((l) => l.id === targetId);
      const row = box.querySelector(`[data-id="${targetId}"] .msg-text`);
      if (line && row) {
        if (row.textContent !== line.text) row.textContent = line.text;
        if (stick) box.scrollTop = box.scrollHeight;
        return;
      }
    }
    box.replaceChildren(...chatLines.map((l) => el('div', { className: `msg-row ${l.who}${l.bad ? ' bad' : ''}`, 'data-id': l.id },
      el('span', { className: 'msg-who', textContent: l.who === 'me' ? 'You' : l.who === 'jarvis' ? (LOOKS.find(([id]) => id === data.config.look)?.[1] || 'JARVIS') : l.who === 'thought' ? 'Thinking' : 'Tool' }),
      el('p', { className: 'msg-text', textContent: l.text }))));
    if (stick) box.scrollTop = box.scrollHeight;
  });
}

function updateMeterDom() {
  const bar = $('live-meter');
  if (!bar) return;
  if (!lastMeter) { bar.textContent = ''; return; }
  bar.replaceChildren(
    el('span', {}, 'Model ', el('b', { textContent: lastMeter.model || modelLabel() })),
    el('span', {}, 'Time ', el('b', { textContent: `${lastMeter.elapsedSec}s` })),
    el('span', {}, 'In/Out ', el('b', { textContent: `${lastMeter.audioInSec}s/${lastMeter.audioOutSec}s` })),
    el('span', {}, 'Tools ', el('b', { textContent: `${lastMeter.toolsOk}✓ ${lastMeter.toolsErr}✕` })),
    el('span', {}, 'Est tok ', el('b', { textContent: `${(lastMeter.estTokensIn || 0) + (lastMeter.estTokensOut || 0)}` })),
  );
}

function updateTimersStrip() {
  const strip = $('timer-strip');
  if (!strip) return;
  const list = backend.timers.list().slice(0, 6);
  strip.hidden = !list.length;
  strip.replaceChildren(...list.map((t) => el('div', { className: `px timer-chip ${t.status}` },
    el('span', { textContent: `${t.label} ${t.status === 'done' ? 'DONE' : formatRemaining(t.remainingMs)}` }),
    el('button', { className: 'link', type: 'button', textContent: t.status === 'running' ? '‖' : t.status === 'paused' ? '▶' : '✕', 'aria-label': t.status === 'running' ? 'Pause' : t.status === 'paused' ? 'Resume' : 'Dismiss', on: { click: () => {
      if (t.status === 'running') backend.timers.pause(t.id);
      else if (t.status === 'paused') backend.timers.resume(t.id);
      else backend.timers.cancel(t.id);
    } } }))));
}

function updateMicBar() {
  const fill = $('mic-fill');
  if (fill) fill.style.width = `${micLevel}%`;
}

// ---- Page Renderers ----
async function switchLiveModel(id, { reconnectIfOpen = true } = {}) {
  const c = data.config;
  const wasActive = engine.isActive;
  const prevModel = engine.activeModel || c.liveModel;
  c.liveModel = id;
  c.voiceMode = 'live';
  quotaTriedModels.delete(id);
  scheduleSave();
  if (wasActive && reconnectIfOpen && prevModel !== id) {
    hangUpCall();
    toast(`Switched to ${SHORT_MODEL[id] || id} — reconnecting…`, 2200);
    await startCall({ modelOverride: id, micOptional: true });
  } else {
    toast(`Active model: ${SHORT_MODEL[id] || id}`, 1800);
  }
  syncHeader();
  renderCurrent();
}

function renderHome() {
  const pane = $('pane-home');
  const c = data.config;
  const activeId = engine.isActive && engine.activeModel ? engine.activeModel : c.liveModel;
  const modelSwitcher = el('div', { className: 'model-pills', role: 'group', 'aria-label': 'Switch Live model' },
    FALLBACK_MODELS.map((id) => {
      const cd = cooldownLeftMs(id);
      const on = activeId === id;
      return el('button', {
        className: `px btn ${on ? 'lit' : 'ghost'} mini model-pill${on ? ' on' : ''}${cd > 0 ? ' cool' : ''}`,
        type: 'button',
        'aria-pressed': String(on),
        on: { click: () => switchLiveModel(id) },
      }, el('span', { className: 'dot', 'aria-hidden': 'true' }), `${SHORT_MODEL[id]}${cd > 0 ? ` ${fmtCooldown(cd)}` : ''}`);
    }));
  const msgInput = el('input', { type: 'text', id: 'composer-input', placeholder: engine.isOpen && isDuplexModel(engine.activeModel || c.liveModel) ? 'Send live text (switches to Live 1)…' : 'Ask Jarvis live…', autocomplete: 'off', 'aria-label': 'Message Jarvis' });
  const composer = el('form', {
    className: 'composer',
    on: { submit: (e) => { e.preventDefault(); const v = msgInput.value; msgInput.value = ''; sendTextMessage(v); } },
  }, el('span', { className: 'px field' }, msgInput), btn('Send', () => { const v = msgInput.value; msgInput.value = ''; sendTextMessage(v); }, { kind: 'primary' }));

  const hero = el('div', { className: 'px hero-card' },
    el('div', { className: 'quick-grid' },
      engine.isActive
        ? btn('Hang up', hangUpCall, { kind: 'danger' })
        : btn('Start Live Call', () => startCall(), { kind: 'primary' }),
      btn(muted ? 'Unmute Mic' : 'Mute Mic', () => { muted = !muted; toast(muted ? 'Mic muted.' : 'Mic live.'); renderHome(); }, { kind: muted ? 'lit' : 'ghost', disabled: !engine.isActive }),
    ),
    modelSwitcher,
    el('div', { className: 'quick-grid three' },
      btn(isEco() ? 'Eco ON' : 'Eco OFF', () => { c.batterySaver = !isEco(); scheduleSave(); syncHeader(); renderHome(); toast(isEco() ? 'Battery & CPU Saver ON' : 'Full effects ON'); }, { kind: isEco() ? 'lit mini' : 'ghost mini' }),
      btn(c.camera ? 'Cam ON' : 'Cam OFF', async () => {
        c.camera = !c.camera; scheduleSave();
        if (engine.isActive) { if (c.camera) await startCamera().catch(() => { c.camera = false; }); else stopCamera(); }
        renderHome();
      }, { kind: c.camera ? 'lit mini' : 'ghost mini' }),
      btn(c.screen ? 'Screen ON' : 'Screen OFF', async () => {
        if (!native) { toast('Screen sharing requires the Android app.'); return; }
        c.screen = !c.screen; scheduleSave();
        if (c.screen) await startScreen().catch((e) => { c.screen = false; toast(e?.message || 'Cancelled.'); });
        else stopScreen();
        renderHome();
      }, { kind: c.screen ? 'lit mini' : 'ghost mini' }),
    ),
    el('div', { className: 'quick-grid three' },
      btn(sysAccess.overlayRunning ? 'Hide Orb' : 'Float Orb', async () => {
        if (!native) { toast('Floating overlay needs the Android app.'); return; }
        try {
          if (sysAccess.overlayRunning) { await Device.stopOverlay(); sysAccess.overlayRunning = false; toast('Overlay hidden.'); }
          else if (!sysAccess.overlay) { await Device.openOverlaySettings(); toast('Allow Display over other apps, then tap Float Orb again.'); }
          else { await Device.startOverlay(); sysAccess.overlayRunning = true; toast('Jarvis is floating on screen.'); }
          renderHome();
        } catch (e) { toast(e?.message || 'Overlay error'); }
      }, { kind: sysAccess.overlayRunning ? 'lit mini' : 'ghost mini' }),
      btn(torchOn ? 'Torch ON' : 'Torch', async () => {
        if (!native) { toast('Flashlight needs the Android app.'); return; }
        try { const r = await Device.deviceTorch({ on: !torchOn }); torchOn = !!r.on; renderHome(); } catch (e) { toast(e?.message || 'No torch'); }
      }, { kind: torchOn ? 'lit mini' : 'ghost mini' }),
      btn('Controls', () => goPage('abilities'), { kind: 'ghost mini' }),
    ),
    el('div', { className: 'quick-grid' },
      btn('Focus 25m', async () => { toast(await toolExec.execute('phone_routine', { name: 'focus' })); renderHome(); }, { kind: 'ghost mini' }),
      btn('Night Mode', async () => { toast(await toolExec.execute('phone_routine', { name: 'night' })); renderHome(); }, { kind: 'ghost mini' }),
    ),
    el('div', { className: 'timer-strip', id: 'timer-strip', hidden: true }),
    el('div', { className: 'meter-bar', id: 'live-meter' }),
  );

  const chat = el('div', { className: 'px chat-card' },
    el('div', { className: 'ghead' }, el('h2', {}, 'Console', el('span', { className: 'n', textContent: modelLabel() }))),
    el('div', { className: 'log-box', id: 'live-log', role: 'log', 'aria-live': 'polite' }),
    composer,
  );

  const recent = data.recent.slice(0, 8);
  const recentSec = el('div', { className: 'group' },
    gHead('Recent', `Today: ${data.usage.requests} req · ${data.usage.liveMinutes}m live · ${data.usage.tokens} tok`, data.recent.length),
    recent.length
      ? el('ul', { className: 'list' }, recent.map((r, i) => el('li', { className: `item ${r.kind}`, style: `--i:${i}` },
          el('span', { className: 'mark', 'aria-hidden': 'true' }),
          el('span', { className: 'text', textContent: r.kind === 'ask' ? `"${r.text}"` : r.text }),
          el('span', { className: 'meta', textContent: ago(r.at) }))))
      : el('p', { className: 'empty', textContent: 'Nothing yet…' }),
    chatLines.length ? btn('New chat', () => { chatLines = []; engine.resetChat(); renderHome(); }, { kind: 'ghost mini' }) : null,
  );

  pane.replaceChildren(hero, chat, recentSec);
  updateChatDom();
  updateMeterDom();
  updateTimersStrip();
}

function renderMemory() {
  const pane = $('pane-memory');
  const tabs = [['flows', 'Flows'], ['facts', 'Facts & Reminders'], ['snippets', 'Snippets'], ['moments', 'Moments']];
  const search = el('input', { type: 'search', value: searchQ, placeholder: 'Search memory…', 'aria-label': 'Search memory', on: { input: (e) => { searchQ = e.target.value; renderMemory(); } } });
  const q = searchQ.trim().toLowerCase();

  const tablist = el('div', { className: 'tabs-wrap', role: 'tablist', 'aria-label': 'Memory sections' },
    tabs.map(([id, label]) => el('button', {
      className: 'tab', type: 'button', role: 'tab', id: `mtab-${id}`, 'aria-selected': String(memoryTab === id),
      tabIndex: memoryTab === id ? 0 : -1,
      on: { click: () => { memoryTab = id; armedKey = null; renderMemory(); } },
    }, label)));

  const flowsPanel = () => {
    const tIn = el('input', { type: 'text', placeholder: 'Add a flow or note to remember…' });
    const list = q ? backend.flows.search(q, 50) : backend.flows.list();
    return el('div', { className: 'tabpanel-inner' },
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, tIn),
        btn('Add', () => { if (!tIn.value.trim()) return; try { backend.flows.add({ text: tIn.value }); toast('Flow saved.'); renderMemory(); } catch (e) { toast(e.message); } }, { kind: 'primary mini' })),
      list.length
        ? el('ul', { className: 'list' }, list.slice(0, 40).map((f) => el('li', { className: 'item mem wrap-row' },
            el('div', { className: 'text' },
              el('strong', { textContent: f.title }),
              el('small', { textContent: `${f.status.toUpperCase()} · ${f.text}` })),
            el('div', { className: 'row-btns icons' },
              f.status !== 'done' ? iconArm('tick', `fl-d-${f.id}`, 'Mark done', () => { backend.flows.update(f.id, { status: 'done' }); renderMemory(); }) : null,
              iconArm('x', `fl-x-${f.id}`, 'Delete flow', () => { backend.flows.remove(f.id); renderMemory(); })))))
        : el('p', { className: 'empty', textContent: 'Every spoken and typed request is indexed here automatically.' }),
    );
  };

  const factsPanel = () => {
    const fIn = el('input', { type: 'text', placeholder: 'Add a fact or reminder…' });
    const dIn = el('input', { type: 'text', placeholder: 'Due (optional, e.g. 5pm)' });
    const facts = data.facts.filter((f) => !q || f.text.toLowerCase().includes(q));
    const rems = data.commitments.filter((c) => !q || c.text.toLowerCase().includes(q));
    return el('div', { className: 'tabpanel-inner' },
      el('div', { className: 'inline-form' },
        el('div', { className: 'inline-row' }, el('span', { className: 'px field' }, fIn), el('span', { className: 'px field' }, dIn)),
        el('div', { className: 'quick-grid' },
          btn('Save Fact', () => { if (!fIn.value.trim()) return; try { backend.memory.addFact(fIn.value); renderMemory(); } catch (e) { toast(e.message); } }, { kind: 'ghost mini' }),
          btn('Add Reminder', () => { if (!fIn.value.trim()) return; backend.memory.addCommitment({ text: fIn.value, due: dIn.value }); renderMemory(); }, { kind: 'primary mini' }))),
      gHead('Reminders', null, rems.length),
      rems.length ? el('ul', { className: 'list' }, rems.map((c) => el('li', { className: 'item mem wrap-row' },
        el('div', { className: 'text' }, c.text, el('small', { textContent: `${c.status.toUpperCase()}${c.due ? ` · due ${c.due}` : ''}` })),
        el('div', { className: 'row-btns icons' },
          c.status === 'open' ? iconArm('tick', `cm-d-${c.id}`, 'Complete', () => { backend.memory.updateCommitment(c.id, { status: 'done' }); renderMemory(); }) : null,
          iconArm('x', `cm-x-${c.id}`, 'Remove', () => { backend.memory.removeCommitment(c.id); renderMemory(); })))))
        : el('p', { className: 'empty', textContent: 'No reminders yet.' }),
      gHead('Facts', null, facts.length),
      facts.length ? el('ul', { className: 'list' }, facts.map((f) => el('li', { className: 'item mem wrap-row' },
        el('div', { className: 'text', textContent: f.text }),
        el('div', { className: 'row-btns icons' }, iconArm('x', `ft-x-${f.id}`, 'Forget fact', () => { backend.memory.forgetFact(f.id); renderMemory(); })))))
        : el('p', { className: 'empty', textContent: 'No facts saved yet.' }),
    );
  };

  const snippetsPanel = () => {
    const tIn = el('input', { type: 'text', placeholder: 'Title' });
    const bIn = el('textarea', { rows: 2, placeholder: 'Snippet text (secrets are blocked automatically)…' });
    const list = backend.snippets.search(q);
    return el('div', { className: 'tabpanel-inner' },
      el('div', { className: 'inline-form' },
        el('span', { className: 'px field' }, tIn),
        el('span', { className: 'px field' }, bIn),
        btn('Save Snippet', () => { try { backend.snippets.save({ title: tIn.value, text: bIn.value }); toast('Snippet saved.'); renderMemory(); } catch (e) { toast(e.message, 3200); } }, { kind: 'primary mini' })),
      list.length ? el('ul', { className: 'list' }, list.map((s) => el('li', { className: 'item mem wrap-row' },
        el('div', { className: 'text' }, el('strong', { textContent: s.title }), el('small', { textContent: s.text.slice(0, 120) })),
        el('div', { className: 'row-btns' },
          el('button', { className: 'link', type: 'button', textContent: 'Copy', on: { click: async () => { await toolExec.copyClipboard(s.text); toast('Copied.'); } } }),
          iconArm('x', `sn-x-${s.id}`, 'Delete snippet', () => { backend.snippets.remove(s.id); renderMemory(); })))))
        : el('p', { className: 'empty', textContent: 'Reusable text snippets saved here.' }),
    );
  };

  const momentsPanel = () => {
    const list = backend.moments.search(q);
    return el('div', { className: 'tabpanel-inner' },
      btn('Capture Moment Now', async () => {
        try { await toolExec.execute('save_moment', { title: `Moment ${new Date().toLocaleTimeString()}`, note: 'Captured from Memory', capture: native }); toast('Moment saved.'); renderMemory(); } catch (e) { toast(e.message); }
      }, { kind: 'primary mini' }),
      list.length ? el('ul', { className: 'list' }, list.map((m) => el('li', { className: 'item mem wrap-row' },
        el('div', { className: 'text' },
          el('strong', { textContent: m.title }),
          el('small', { textContent: m.note || ago(m.createdAt) }),
          m.image ? el('img', { className: 'moment-img', src: `data:image/jpeg;base64,${m.image}`, alt: m.title }) : null),
        iconArm('x', `mm-x-${m.id}`, 'Delete moment', () => { backend.moments.remove(m.id); renderMemory(); }))))
        : el('p', { className: 'empty', textContent: 'Saved screen snapshots and visual bookmarks appear here.' }),
    );
  };

  const panels = [
    ['flows', flowsPanel],
    ['facts', factsPanel],
    ['snippets', snippetsPanel],
    ['moments', momentsPanel],
  ].map(([id, fn]) => {
    const p = el('div', { role: 'tabpanel', 'aria-labelledby': `mtab-${id}`, hidden: memoryTab === id ? false : 'until-found' }, fn());
    p.addEventListener('beforematch', () => { memoryTab = id; renderMemory(); });
    return p;
  });

  pane.replaceChildren(
    gHead('Memory', 'Flows, facts, reminders, snippets, and saved moments.'),
    el('span', { className: 'px field' }, search),
    tablist,
    el('div', { className: 'tabpanels' }, panels),
  );
}

function renderAbilities() {
  const pane = $('pane-abilities');
  const ruleIn = el('input', { type: 'text', placeholder: 'Add blocked app or site (e.g. bank)…' });
  const tmDur = el('input', { type: 'text', placeholder: '3m, 90s, 1:30…' });
  const tmLbl = el('input', { type: 'text', placeholder: 'Label' });
  const timersList = backend.timers.list();

  const accessRow = (label, ok, desc, actionLabel, onAction) => el('div', { className: 'setting' },
    el('span', {}, el('span', { className: `led${ok ? ' on' : ''}`, style: 'margin-right:8px;vertical-align:middle;' }), label, el('small', { textContent: desc })),
    actionLabel ? btn(actionLabel, onAction, { kind: ok ? 'lit mini' : 'ghost mini' }) : el('span', { className: 'hint', textContent: ok ? 'GRANTED' : 'ADB' }));

  const volSlider = el('input', {
    type: 'range', min: 0, max: 100, value: volInfo.percent ?? 50,
    on: { change: async (e) => { if (!native) return; try { volInfo = await Device.deviceVolume({ action: 'set', stream: 'music', value: Number(e.target.value) }); toast(`Media ${volInfo.percent}%`); } catch (err) { toast(err?.message); } } },
  });
  const brightSlider = el('input', {
    type: 'range', min: 1, max: 100, value: brightInfo.percent > 0 ? brightInfo.percent : 50,
    on: { change: async (e) => { if (!native) return; try { brightInfo = await Device.deviceBrightness({ action: 'set', value: Number(e.target.value) }); toast(`Brightness ${brightInfo.percent}%`); } catch (err) { toast(err?.message); } } },
  });

  pane.replaceChildren(
    gHead('Abilities', 'Floating Jarvis, Assistant role, system controls, ADB permissions, Privacy Guard, Timers & tools.'),
    el('div', { className: 'px card-box' },
      gHead('PC-Like Controls & Routines', 'Hardware, media, brightness, torch, and Bixby-style quick routines.'),
      el('div', { className: 'quick-grid three' },
        btn(sysAccess.overlayRunning ? 'Hide Orb' : 'Float Orb', async () => {
          if (!native) { toast('Needs Android app.'); return; }
          try {
            if (sysAccess.overlayRunning) await Device.stopOverlay();
            else if (!sysAccess.overlay) await Device.openOverlaySettings();
            else await Device.startOverlay();
            await refreshAccStatus();
          } catch (e) { toast(e?.message); }
        }, { kind: sysAccess.overlayRunning ? 'lit mini' : 'primary mini' }),
        btn(torchOn ? 'Torch ON' : 'Torch OFF', async () => {
          if (!native) return;
          try { const r = await Device.deviceTorch({ on: !torchOn }); torchOn = !!r.on; renderAbilities(); } catch (e) { toast(e?.message); }
        }, { kind: torchOn ? 'lit mini' : 'ghost mini' }),
        btn('Set Assistant', () => native ? Device.openAssistantSettings().catch(() => {}) : toast('Needs Android app.'), { kind: 'ghost mini' }),
      ),
      el('div', { className: 'range-row' }, el('p', { className: 'sub', textContent: `Media Volume (${volInfo.percent ?? 50}% · ${volInfo.ringer || 'normal'})` }), volSlider),
      el('div', { className: 'range-row' }, el('p', { className: 'sub', textContent: `Brightness (${brightInfo.percent > 0 ? brightInfo.percent + '%' : '—'}${sysAccess.writeSettings ? '' : ' · grant Write Settings'})` }), brightSlider),
      el('div', { className: 'quick-grid three' },
        btn('Normal', async () => { if (!native) return; volInfo = await Device.deviceVolume({ action: 'ringer', mode: 'normal' }); renderAbilities(); }, { kind: volInfo.ringer === 'normal' ? 'lit mini' : 'ghost mini' }),
        btn('Vibrate', async () => { if (!native) return; volInfo = await Device.deviceVolume({ action: 'ringer', mode: 'vibrate' }); renderAbilities(); }, { kind: volInfo.ringer === 'vibrate' ? 'lit mini' : 'ghost mini' }),
        btn('Silent', async () => { if (!native) return; volInfo = await Device.deviceVolume({ action: 'ringer', mode: 'silent' }); renderAbilities(); }, { kind: volInfo.ringer === 'silent' ? 'lit mini' : 'ghost mini' }),
      ),
      el('div', { className: 'quick-grid three' },
        btn('Prev', () => native && Device.deviceVolume({ action: 'media', command: 'previous' }).catch(() => {}), { kind: 'ghost mini' }),
        btn('Play/Pause', () => native && Device.deviceVolume({ action: 'media', command: 'play_pause' }).catch(() => {}), { kind: 'ghost mini' }),
        btn('Next', () => native && Device.deviceVolume({ action: 'media', command: 'next' }).catch(() => {}), { kind: 'ghost mini' }),
      ),
      el('div', { className: 'quick-grid' },
        btn('Focus 25m', async () => { toast(await toolExec.execute('phone_routine', { name: 'focus' })); renderAbilities(); }, { kind: 'ghost mini' }),
        btn('Night Mode', async () => { toast(await toolExec.execute('phone_routine', { name: 'night' })); renderAbilities(); }, { kind: 'ghost mini' }),
        btn('Ready Mode', async () => { toast(await toolExec.execute('phone_routine', { name: 'ready' })); renderAbilities(); }, { kind: 'ghost mini' }),
        btn('Drive Mode', async () => { toast(await toolExec.execute('phone_routine', { name: 'drive' })); renderAbilities(); }, { kind: 'ghost mini' }),
      ),
      el('div', { className: 'quick-grid three' },
        ['wifi', 'bluetooth', 'display', 'battery', 'storage', 'developer'].map((p) =>
          btn(p.toUpperCase(), () => native ? Device.openSettingsPanel({ panel: p }).catch(() => {}) : toast('Needs Android app.'), { kind: 'ghost mini' }))),
    ),
    el('div', { className: 'px card-box' },
      gHead('System Access Matrix (Android & ADB)', native ? 'Official OS permissions + optional ADB-granted powers.' : 'Browser mode — native control requires Android app.'),
      accessRow('Floating Overlay', sysAccess.overlay, 'Draw Jarvis orb over any app.', sysAccess.overlay ? 'ON' : 'Allow', () => native && Device.openOverlaySettings().catch(() => {})),
      accessRow('Accessibility Control', sysAccess.accessibility, 'Read controls, tap, type, scroll, global actions.', sysAccess.accessibility ? 'ON' : 'Enable', () => native && Device.openAccessibilitySettings().catch(() => {})),
      accessRow('Notification Access', sysAccess.notifications, 'Read current notifications by voice.', sysAccess.notifications ? 'ON' : 'Enable', () => native && Device.openNotificationSettings().catch(() => {})),
      accessRow('Write Settings', sysAccess.writeSettings, 'Brightness, timeout, rotation, font scale.', sysAccess.writeSettings ? 'ON' : 'Allow', () => native && Device.openSettingsPanel({ panel: 'write_settings' }).catch(() => {})),
      accessRow('Usage Access', sysAccess.usageStats, 'Top apps & screen time telemetry.', sysAccess.usageStats ? 'ON' : 'Allow', () => native && Device.openSettingsPanel({ panel: 'usage_access' }).catch(() => {})),
      accessRow('WRITE_SECURE_SETTINGS', sysAccess.writeSecureSettings, 'Optional ADB grant for night/animation/DNS settings.', null),
      accessRow('DUMP (Diagnostics)', sysAccess.dump, 'Optional ADB grant for read-only dumpsys.', null),
      native ? el('div', { className: 'quick-grid' },
        btn('Copy ADB Grant Cmds', async () => { await toolExec.copyClipboard(sysAccess.adbCommands || ''); toast('ADB grant commands copied!'); }, { kind: 'primary mini' }),
        btn('Refresh Status', () => refreshAccStatus(), { kind: 'ghost mini' })) : null,
    ),
    devInfo ? el('div', { className: 'px card-box' },
      gHead('Live Device Telemetry', `${devInfo.manufacturer} ${devInfo.model} · Android ${devInfo.android} (SDK ${devInfo.sdk})`),
      el('p', { className: 'hint', textContent: `RAM: ${Math.round((devInfo.ramTotalMb - devInfo.ramAvailMb) / 102.4) / 10} / ${Math.round(devInfo.ramTotalMb / 102.4) / 10} GB · Storage: ${devInfo.storageUsedGb}/${devInfo.storageTotalGb} GB (${devInfo.storageFreeGb} GB free)` }),
      el('p', { className: 'hint', textContent: `Screen: ${devInfo.screen} · Uptime: ${devInfo.uptimeMin}m · Patch: ${devInfo.securityPatch || 'n/a'}` }),
      el('p', { className: 'hint', textContent: `Net: ${netInfo?.transport || '?'} · BT: ${netInfo?.bluetoothEnabled ? 'ON' : 'OFF'} · Dev: ${devInfo.devOptions ? 'ON' : 'OFF'} · USB Debug: ${devInfo.usbDebug ? 'ON' : 'OFF'} · Wireless Debug: ${devInfo.wifiDebug ? 'ON' : 'OFF'}` }),
    ) : null,
    el('div', { className: 'px card-box' },
      toggleRow('Privacy Guard', `Blocks capture on ${backend.privacy.status().defaults} built-in sensitive apps/sites + ${data.config.privacyExtra.length} custom.`, data.config.privacyEnabled, () => {
        backend.privacy.toggle(!data.config.privacyEnabled); renderAbilities();
      }, 'privacy'),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, ruleIn),
        btn('Add Rule', () => { try { backend.privacy.add(ruleIn.value); renderAbilities(); } catch (e) { toast(e.message); } }, { kind: 'ghost mini' })),
      data.config.privacyExtra.length ? el('div', { className: 'tag-row' }, data.config.privacyExtra.map((r) => el('button', {
        className: 'tag', type: 'button', textContent: `${r} ✕`, on: { click: () => { backend.privacy.remove(r); renderAbilities(); } },
      }))) : null,
    ),
    el('div', { className: 'px card-box' },
      gHead('Timers', 'Independent countdowns across Live, Duplex, and Classic.', timersList.length),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, tmDur),
        el('span', { className: 'px field' }, tmLbl),
        btn('Start', () => { try { backend.timers.set({ duration: tmDur.value, label: tmLbl.value || 'Timer' }); renderAbilities(); } catch (e) { toast(e.message); } }, { kind: 'primary mini' })),
      timersList.length ? el('ul', { className: 'list' }, timersList.map((t) => el('li', { className: 'item wrap-row' },
        el('div', { className: 'text' }, `${t.label} — ${t.status === 'done' ? 'DONE' : formatRemaining(t.remainingMs)}`, el('small', { textContent: t.status.toUpperCase() })),
        el('div', { className: 'row-btns' },
          t.status === 'running' ? el('button', { className: 'link', type: 'button', textContent: 'Pause', on: { click: () => { backend.timers.pause(t.id); renderAbilities(); } } }) : null,
          t.status === 'paused' ? el('button', { className: 'link', type: 'button', textContent: 'Resume', on: { click: () => { backend.timers.resume(t.id); renderAbilities(); } } }) : null,
          el('button', { className: 'link', type: 'button', textContent: '+1m', on: { click: () => { backend.timers.extend(t.id, '1m'); renderAbilities(); } } }),
          el('button', { className: 'link danger', type: 'button', textContent: '✕', on: { click: () => { backend.timers.cancel(t.id); renderAbilities(); } } }))))) : el('p', { className: 'empty', textContent: 'No timers running.' }),
    ),
    el('div', { className: 'px card-box' },
      gHead('Undo History', 'Reverse recent note, snippet, flow, or clipboard changes.', data.undo.length),
      btn('Undo Last Action', async () => { toast(await backend.undoLast(toolExec.copyClipboard)); renderAbilities(); }, { kind: 'ghost mini', disabled: !data.undo.length }),
      data.undo.slice(0, 5).map((u) => el('p', { className: 'hint', textContent: `· ${u.label} (${ago(u.at)})` })),
    ),
    el('div', { className: 'px card-box' },
      gHead('PC Remote Bridge (HTTPS Funnel)', 'Chat with and control your PC Jarvis from anywhere over HTTPS Funnel (protected by Bearer token).'),
      el('span', { className: 'px field' }, el('input', { type: 'url', value: data.config.pcBridgeUrl || '', placeholder: 'https://<your-pc>.ts.net/jarvis', 'aria-label': 'PC Bridge URL', on: { input: (e) => { data.config.pcBridgeUrl = e.target.value; scheduleSave(); } } })),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, el('input', { type: showPcToken ? 'text' : 'password', value: pcBridgeToken, placeholder: 'PC Bridge Bearer token', autocomplete: 'off', 'aria-label': 'PC Bridge token', on: { input: (e) => { pcBridgeToken = e.target.value; safeStorage.set('jarvis-pc-bridge-token', pcBridgeToken.trim()); } } })),
        btn(showPcToken ? 'Hide' : 'Show', () => { showPcToken = !showPcToken; renderAbilities(); }, { kind: 'ghost mini' })),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, el('input', { type: 'text', value: pcAskText, placeholder: 'Chat with your PC Jarvis…', 'aria-label': 'Message for PC Jarvis', on: { input: (e) => { pcAskText = e.target.value; } } })),
        btn(pcChatBusy ? '…' : 'Send to PC', async () => {
          const text = pcAskText.trim();
          if (!text) return;
          pcAskText = ''; pcChatBusy = true;
          pcFeed.push({ role: 'me', text });
          renderAbilities();
          try {
            const reply = await toolExec.execute('pc_ask', { text });
            pcFeed.push({ role: 'jarvis', text: reply });
            pcFeed = pcFeed.slice(-30);
          } catch (e) { pcFeed.push({ role: 'error', text: e.message }); }
          pcChatBusy = false; renderAbilities();
        }, { kind: 'primary mini', disabled: pcChatBusy })),
      el('div', { className: 'quick-grid three' },
        btn('Status', async () => { try { pcBridgeOut = await toolExec.execute('pc_status', {}); } catch (e) { pcBridgeOut = `Error: ${e.message}`; } renderAbilities(); }, { kind: 'ghost mini' }),
        btn('Sync', async () => { try { pcBridgeOut = await toolExec.execute('pc_sync_flows', {}); } catch (e) { pcBridgeOut = `Error: ${e.message}`; } renderAbilities(); }, { kind: 'ghost mini' }),
        btn('Stop PC', async () => { try { pcBridgeOut = await toolExec.execute('pc_stop', {}); } catch (e) { pcBridgeOut = `Error: ${e.message}`; } renderAbilities(); }, { kind: 'danger mini' })),
      pcFeed.length ? el('div', { className: 'log-box', style: 'max-height:170px;' }, pcFeed.map((m) => el('div', { className: `msg-row ${m.role === 'me' ? 'me' : m.role === 'error' ? 'tool bad' : 'jarvis'}` },
        el('span', { className: 'msg-who', textContent: m.role === 'me' ? 'You' : m.role === 'error' ? 'Error' : 'PC Jarvis' }),
        el('p', { className: 'msg-text', textContent: m.text })))) : null,
      pcBridgeOut ? el('pre', { className: 'msg-text', style: 'max-height:120px;overflow:auto;padding:8px;border:1px solid var(--line);background:#061719;font-size:10px;', textContent: pcBridgeOut }) : null,
    ),
    el('div', { className: 'px card-box' },
      gHead('Background Terminal (Built-In)', 'Runs /system/bin/sh natively inside Jarvis — no external terminal app needed (Android app sandbox).'),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, el('input', { type: 'text', value: shellCmd, placeholder: 'uname -a, getprop, df -h…', 'aria-label': 'Shell command', on: { input: (e) => { shellCmd = e.target.value; } } })),
        btn(shellBusy ? '…' : 'Run', async () => {
          if (!native) { toast('Built-in shell needs the Android app.'); return; }
          if (!shellCmd.trim()) return;
          shellBusy = true; renderAbilities();
          try { shellOut = await toolExec.execute('phone_shell', { command: shellCmd }); }
          catch (e) { shellOut = `Error: ${e?.message || e}`; }
          shellBusy = false; renderAbilities();
        }, { kind: 'primary mini', disabled: shellBusy })),
      el('div', { className: 'quick-grid three' },
        [['SYS', 'uname -a; getprop ro.product.model; getprop ro.build.version.release'], ['DISK', 'df -h /data /storage/emulated 2>/dev/null || df -h'], ['MEM', 'cat /proc/meminfo | head -n 6']].map(([lbl, cmd]) =>
          btn(lbl, () => { shellCmd = cmd; renderAbilities(); }, { kind: 'ghost mini' }))),
      shellOut ? el('pre', { className: 'msg-text', style: 'max-height:180px;overflow:auto;padding:8px;border:1px solid var(--line);background:#061719;font-size:10px;', textContent: shellOut }) : null,
    ),
    el('div', { className: 'px card-box' },
      gHead('Active Tools', 'Shared PC + native phone + Bixby/Gemini/ADB tools.', TOOL_DEFS.length),
      el('div', { className: 'tools-grid' }, TOOL_DEFS.map((t) => el('div', { className: 'px tool-pill' }, el('b', { textContent: t.name }), t.duplex ? 'Live · Duplex · Classic' : 'Live · Classic'))),
    ),
  );
}

function renderModel() {
  const pane = $('pane-model');
  const c = data.config;
  const keyIn = el('input', {
    type: showKey ? 'text' : 'password', value: apiKey, autocomplete: 'off', autocapitalize: 'off', spellcheck: false,
    placeholder: 'AIza… (from Google AI Studio)', 'aria-label': 'Gemini API key',
    on: { input: (e) => { apiKey = e.target.value; if (c.rememberKey) safeStorage.set(LEGACY_KEY_STORAGE, apiKey.trim()); syncHeader(); } },
  });

  const liveModels = [...LIVE_MODEL_CHOICES, { id: 'gemini-4-live-translate', name: 'Live Translate', why: 'Real-time speech-to-speech translation across 70+ languages.' }];

  pane.replaceChildren(
    gHead('Model', 'Live-only mode — API key, Live model, and reasoning depth. No Classic chat fallback.'),
    el('div', { className: 'px card-box' },
      el('p', { className: 'sub', textContent: 'Gemini API Key' }),
      el('div', { className: 'inline-row' },
        el('span', { className: 'px field' }, keyIn),
        btn(showKey ? 'Hide' : 'Show', () => { showKey = !showKey; renderModel(); }, { kind: 'ghost mini' })),
      toggleRow('Remember on this phone', 'Stored locally in app storage only.', c.rememberKey, () => {
        c.rememberKey = !c.rememberKey;
        if (c.rememberKey && apiKey.trim()) safeStorage.set(LEGACY_KEY_STORAGE, apiKey.trim());
        else safeStorage.remove(LEGACY_KEY_STORAGE);
        scheduleSave(); renderModel();
      }, 'remember-key'),
    ),
    el('div', { className: 'group' },
      el('p', { className: 'sub', textContent: 'Live Model (Live-to-Live)' }),
      el('div', { className: 'providers two' }, liveModels.map((m) => {
        const cd = cooldownLeftMs(m.id);
        return el('button', {
          className: `px prov${c.liveModel === m.id ? ' on' : ''}`, type: 'button', 'aria-pressed': String(c.liveModel === m.id),
          on: { click: () => switchLiveModel(m.id) },
        },
        m.name,
        el('span', { className: `cd-badge${cd > 0 ? '' : ' ok'}`, textContent: cd > 0 ? `WAIT ${fmtCooldown(cd)}` : 'READY' }),
        el('span', { className: `led${c.liveModel === m.id ? ' on' : ''}` }),
        el('small', { textContent: m.id === 'gemini-live-1' ? 'Live Interactions with ephemeral auth token, fast tool calls, and instant text barge-in.' : m.why }));
      }))),
    el('div', { className: 'px card-box' },
      el('p', { className: 'sub', textContent: `Rate Limits & Efficiency · Today: ${data.usage.requests} req · ${data.usage.liveMinutes}m live · ${data.usage.tokens} tok` }),
      toggleRow('Auto-switch on rate limit', 'When a model returns 429 / quota, switch to the next healthy Live model automatically.', c.autoSwitchModel !== false, () => {
        c.autoSwitchModel = c.autoSwitchModel === false; scheduleSave(); renderModel();
      }, 'auto-switch'),
      toggleRow('Battery & CPU Saver', '12/24 FPS LED avatars (paused in background), 0.5 FPS deduped camera, 700 ms silence VAD tail, lighter CSS.', isEco(), () => {
        c.batterySaver = !isEco(); scheduleSave(); syncHeader(); renderModel();
      }, 'battery-saver'),
      btn('Reset Cooldowns', () => { c.modelCooldowns = {}; quotaTriedModels.clear(); scheduleSave(); renderCurrent(); toast('All model cooldowns cleared.'); }, { kind: 'ghost mini' }),
      el('p', { className: 'sub', textContent: 'Reasoning Depth' }),
      el('div', { className: 'picks', role: 'radiogroup', 'aria-label': 'Reasoning depth' },
        [['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']].map(([v, label]) =>
          el('button', {
            className: 'px chord', type: 'button', role: 'radio', 'aria-checked': String(c.liveThinking === v),
            on: { click: () => { c.liveThinking = v; scheduleSave(); renderModel(); } },
          }, el('span', { className: 'px cap', textContent: label })))),
    ),
  );
}

function renderAppearance() {
  const pane = $('pane-appearance');
  const c = data.config;
  const grid = lookTilesMap.get('_grid') || el('div', { className: 'looks', role: 'radiogroup', 'aria-label': 'Look' });
  lookTilesMap.set('_grid', grid);
  grid.replaceChildren(...LOOKS.map(([id, name]) => {
    let t = lookTilesMap.get(id);
    if (!t) {
      const cv = el('canvas', { 'aria-hidden': 'true' });
      const b = el('button', { className: 'px looktile', type: 'button', role: 'radio' }, cv, el('span', { className: 'name', textContent: name }));
      const r = avatarHost.mount(cv, 96, 70, { look: id, y: 0.55, form: c.size });
      t = { b, r };
      b.addEventListener('click', () => {
        if (c.look !== id) {
          c.look = id;
          c.liveVoice = LOOK_DEFAULT_VOICE[id] || c.liveVoice;
          r?.act('hype');
          headerAvatar?.setLook(id);
          headerAvatar?.act('wave');
          quip(LOOK_QUIPS[id] || 'At your service.');
          scheduleSave();
          syncHeader();
          renderAppearance();
        }
      });
      lookTilesMap.set(id, t);
    }
    t.r?.setForm(c.size);
    t.b.setAttribute('aria-checked', String(c.look === id));
    return t.b;
  }));

  pane.replaceChildren(
    gHead('Appearance', 'Exact PC LED dot-matrix characters. Each look brings its own persona and voice.'),
    grid,
    el('div', { className: 'px card-box' },
      el('p', { className: 'sub', textContent: 'Avatar Size' }),
      el('div', { className: 'picks', role: 'radiogroup', 'aria-label': 'Avatar size' },
        [['default', 'Default'], ['small', 'Small']].map(([v, label]) =>
          el('button', {
            className: 'px chord', type: 'button', role: 'radio', 'aria-checked': String(c.size === v),
            on: { click: () => { c.size = v; scheduleSave(); syncHeader(); renderAppearance(); } },
          }, el('span', { className: 'px cap', textContent: label })))),
      toggleRow('Reduce CRT & motion effects', 'Disables CRT switch-on and row dissolve animations.', c.reducedEffects, () => {
        c.reducedEffects = !c.reducedEffects; scheduleSave(); syncHeader(); renderAppearance();
      }, 'reduced-fx'),
    ),
  );
}

function renderSpeaking() {
  const pane = $('pane-speaking');
  const c = data.config;
  const voiceIdIn = el('input', { type: 'text', value: c.voiceId || '', placeholder: 'voice_… / voicekey_… (optional)', on: { input: (e) => { c.voiceId = e.target.value; scheduleSave(); } } });
  const langIn = el('input', { type: 'text', value: c.targetLang || 'es', placeholder: 'es, fr, ne, ar…', on: { input: (e) => { c.targetLang = e.target.value; scheduleSave(); } } });

  pane.replaceChildren(
    gHead('Speaking', 'Voices, languages, vision input, and proactive speaking.'),
    el('div', { className: 'px card-box' },
      el('p', { className: 'sub', textContent: 'Live Voice (preset)' }),
      el('span', { className: 'px field select' },
        el('select', { 'aria-label': 'Live voice', on: { change: (e) => { c.liveVoice = e.target.value; scheduleSave(); } } },
          LIVE_VOICES.map((v) => el('option', { value: v, textContent: v === 'Fola' ? 'Fola (Duplex default)' : v, selected: c.liveVoice === v })))),
      el('p', { className: 'sub', textContent: 'Replicated Voice ID (Paid Tier 3, optional)' }),
      el('span', { className: 'px field' }, voiceIdIn),
      el('p', { className: 'sub', textContent: 'Live Translate Target Language' }),
      el('span', { className: 'px field' }, langIn),
    ),
    el('div', { className: 'px card-box' },
      toggleRow('Camera vision (1 fps)', 'Streams rear camera frames during Live calls.', c.camera, async () => {
        c.camera = !c.camera; scheduleSave();
        if (engine.isActive) { if (c.camera) await startCamera().catch(() => { c.camera = false; }); else stopCamera(); }
        renderSpeaking();
      }, 'cam'),
      toggleRow('Phone screen vision', native ? 'Shares the Android screen via MediaProjection.' : 'Needs the Jarvis Android app.', c.screen, async () => {
        if (!native) { toast('Needs the Android app.'); return; }
        c.screen = !c.screen; scheduleSave();
        if (c.screen) await startScreen().catch(() => { c.screen = false; }); else stopScreen();
        renderSpeaking();
      }, 'scr'),
      toggleRow('Gemini Live audio mode', 'ON = exact Google Gemini Live method (MODE_IN_COMMUNICATION + hardware AEC, zero self-echo). OFF = non-call MODE_NORMAL with safety mute.', c.audioMode !== 'assistant', () => {
        c.audioMode = c.audioMode === 'assistant' ? 'comm' : 'assistant'; scheduleSave();
        if (native) Device.setAssistantAudioMode({ mode: c.audioMode }).catch(() => {});
        renderSpeaking();
      }, 'amode'),
      toggleRow('Barge-in', headsetConnected ? `Full-duplex (${audioRoute}) — pure earbud audio.` : c.audioMode !== 'assistant' ? 'Hardware echo cancellation active — interrupt Jarvis naturally.' : 'Non-call mode mutes residual bleed unless ERLE ≥ 6 dB.', c.bargeIn !== false, () => {
        c.bargeIn = c.bargeIn === false; scheduleSave(); renderSpeaking();
      }, 'barge'),
      toggleRow('Proactive video', supportsProactiveVideo(c.liveModel) ? 'Speaks briefly on meaningful screen or camera changes (high detail on Gemini 4 Live).' : 'Turn on screen/camera; best on Gemini 4 Live.', c.proactiveVideo, () => {
        c.proactiveVideo = !c.proactiveVideo; scheduleSave();
        if (engine.isActive && engine.mode === 'bidi') { hangUpCall(); setTimeout(() => startCall(), 150); }
        renderSpeaking();
      }, 'proactive'),
    ),
  );
}

function renderListening() {
  const pane = $('pane-listening');
  const c = data.config;
  const wakeIn = el('input', { type: 'text', value: c.wakeName || 'Jarvis', on: { input: (e) => { c.wakeName = e.target.value; scheduleSave(); } } });
  const gateSlider = el('input', { type: 'range', min: 0, max: 100, value: c.noiseGate ?? 0, on: { input: (e) => { c.noiseGate = Number(e.target.value); scheduleSave(); const mark = $('gate-mark'); if (mark) mark.style.left = `${c.noiseGate * 0.12}%`; } } });

  pane.replaceChildren(
    gHead('Listening', 'Wake word, background "Hey Jarvis", microphone noise gate, live input meter, and screen wake lock.'),
    el('div', { className: 'px card-box' },
      toggleRow('Background "Hey Jarvis"', native ? 'On-device SpeechRecognizer listener (matches Hey/Hi/OK + phonetic Jarvis). Pauses automatically when screen is off or during a Live call. (Android restricts screen-off DSP hotword to system apps.)' : 'Requires the Android app.', !!c.backgroundWake, async () => {
        if (!native) { toast('Needs the Android app.'); return; }
        c.backgroundWake = !c.backgroundWake;
        scheduleSave();
        try {
          if (c.backgroundWake) {
            const st = await Device.ensureMediaPermissions({ camera: false });
            if (!st.microphone) { c.backgroundWake = false; scheduleSave(); toast('Microphone permission required.'); renderListening(); return; }
            await Device.startWakeService({ wakeName: c.wakeName || 'Jarvis' });
            toast(`Listening for "Hey ${c.wakeName || 'Jarvis'}" while screen is awake.`);
          } else {
            await Device.stopWakeService();
            toast('Background wake listener stopped.');
          }
        } catch (e) {
          c.backgroundWake = false; scheduleSave(); toast(e?.message || 'Could not toggle wake listener.');
        }
        renderListening();
      }, 'bg-wake'),
      toggleRow('Wake word in Live', 'Replies only when addressed by the wake word below.', c.wakeWord, () => { c.wakeWord = !c.wakeWord; scheduleSave(); renderListening(); }, 'wake'),
      el('p', { className: 'sub', textContent: 'Wake Word Name' }),
      el('span', { className: 'px field' }, wakeIn),
      el('div', { className: 'range-row' },
        el('p', { className: 'sub', textContent: `Mic Noise Gate (${c.noiseGate ?? 0}%)` }),
        gateSlider,
        el('div', { className: 'mic-meter' }, el('i', { id: 'mic-fill' }), el('span', { className: 'gate-mark', id: 'gate-mark', style: `left:${(c.noiseGate ?? 0) * 0.12}%` }))),
      toggleRow('Keep screen awake while Live', 'Prevents the phone from sleeping mid-call.', c.keepAwake, () => { c.keepAwake = !c.keepAwake; scheduleSave(); renderListening(); }, 'awake'),
    ),
  );
  updateMicBar();
}

function renderGeneral() {
  const pane = $('pane-general');
  const c = data.config;
  const nameIn = el('input', { type: 'text', value: c.userName || 'Bhugol', on: { input: (e) => { c.userName = e.target.value; scheduleSave(); } } });
  const importInput = el('input', {
    type: 'file', accept: 'application/json', hidden: true,
    on: {
      change: async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        try { data = importBundle(await f.text()); await saveData(data, { native }); syncHeader(); renderGeneral(); toast('Backup imported.'); }
        catch (err) { toast(`Import failed: ${err.message}`); }
      },
    },
  });

  pane.replaceChildren(
    gHead('General', 'Profile, logging, backups, diagnostics, and authorship.'),
    el('div', { className: 'px card-box' },
      el('p', { className: 'sub', textContent: 'Your Name' }),
      el('span', { className: 'px field' }, nameIn),
      toggleRow('Keep conversation history', 'Stores transcripts locally on this phone.', c.conversationLog, () => { c.conversationLog = !c.conversationLog; scheduleSave(); renderGeneral(); }, 'convlog'),
    ),
    el('div', { className: 'px card-box' },
      gHead('Data & Diagnostics', 'Keys are never included in exports or diagnostics.'),
      el('div', { className: 'quick-grid' },
        btn('Export JSON', () => {
          const blob = new Blob([exportBundle(data)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `jarvis-backup-${new Date().toISOString().slice(0, 10)}.json`;
          a.click();
          toast('Export ready.');
        }, { kind: 'ghost mini' }),
        btn('Import JSON', () => importInput.click(), { kind: 'ghost mini' })),
      importInput,
      btn('Copy Diagnostics', async () => {
        const info = { version: appVersion, platform: native ? 'android' : 'web', voiceMode: c.voiceMode, liveModel: c.liveModel, liveThinking: c.liveThinking, look: c.look, accessibility: accStatus, counts: { flows: data.flows.length, facts: data.facts.length, reminders: data.commitments.length, snippets: data.snippets.length, timers: data.timers.length, notes: data.notes.length } };
        await toolExec.copyClipboard(JSON.stringify(info, null, 2));
        toast('Diagnostics copied (no keys included).');
      }, { kind: 'ghost mini' }),
      armButton('Clear chat & history', 'Confirm clear', 'clear-chat', () => { chatLines = []; data.conversations = []; data.recent = []; scheduleSave(); renderGeneral(); toast('History cleared.'); }),
    ),
    el('div', { className: 'px card-box' },
      gHead(`Jarvis v${appVersion}`, 'Made by Bhugol Gautam (based on Roamies by Ken Kai).'),
      el('p', { className: 'hint', textContent: 'Standalone Android edition with the exact PC LED-panel design system, animated dot-matrix looks, and shared backend logic (Gemini 4 Live, Gemini Live 1, Duplex 1, Live Translate, Classic chat, Flows, Timers, Snippets, Moments, Undo, Privacy Guard, Second Brain).' }),
    ),
  );
}

function renderSecondBrain() {
  const pane = $('pane-secondbrain');
  const titleIn = el('input', { type: 'text', value: noteDraft.title, placeholder: 'Note title', on: { input: (e) => { noteDraft.title = e.target.value; } } });
  const tagsIn = el('input', { type: 'text', value: noteDraft.tags, placeholder: 'tags (comma separated)', on: { input: (e) => { noteDraft.tags = e.target.value; } } });
  const bodyIn = el('textarea', { rows: 6, value: noteDraft.body, placeholder: 'Write notes Jarvis reads on every call & chat…', on: { input: (e) => { noteDraft.body = e.target.value; const cnt = $('sb-count'); if (cnt) cnt.textContent = `${e.target.value.length} chars`; } } });

  pane.replaceChildren(
    gHead('Second brain', 'Persistent on-phone notes shared with Jarvis (auto-imported from jarvis-notes.txt).', data.notes.length),
    el('div', { className: 'px card-box' },
      el('span', { className: 'px field' }, titleIn),
      el('span', { className: 'px field' }, tagsIn),
      el('span', { className: 'px field' }, bodyIn),
      el('div', { className: 'notesmeta' },
        el('span', { className: 'hint', id: 'sb-count', textContent: `${noteDraft.body.length} chars` }),
        el('div', { className: 'row-btns' },
          btn('New', () => { selectedNoteId = null; noteDraft = { title: '', body: '', tags: '' }; renderSecondBrain(); }, { kind: 'ghost mini' }),
          btn('Save', () => {
            try {
              const saved = backend.notes.write({ id: selectedNoteId, title: noteDraft.title, body: noteDraft.body, tags: noteDraft.tags });
              selectedNoteId = saved.id;
              toast('Note saved.');
              renderSecondBrain();
            } catch (e) { toast(e.message, 3200); }
          }, { kind: 'primary mini' }))),
    ),
    data.notes.length ? el('ul', { className: 'list' }, data.notes.map((n) => el('li', { className: 'item mem wrap-row' },
      el('div', { className: 'text', on: { click: () => { selectedNoteId = n.id; noteDraft = { title: n.title, body: n.body, tags: (n.tags || []).join(', ') }; renderSecondBrain(); } } },
        el('strong', { textContent: n.title }),
        el('small', { textContent: n.body.slice(0, 100) })),
      iconArm('x', `nt-x-${n.id}`, 'Delete note', () => { backend.notes.remove(n.id); if (selectedNoteId === n.id) { selectedNoteId = null; noteDraft = { title: '', body: '', tags: '' }; } renderSecondBrain(); }))))
      : el('p', { className: 'empty', textContent: 'No notes yet.' }),
  );
}

async function renderWhatsNew() {
  const pane = $('pane-whatsnew');
  if (!whatsNewData) {
    pane.replaceChildren(gHead("What's new", 'Loading PC release history…'));
    try { whatsNewData = await fetch('./whatsnew.json').then((r) => r.json()); } catch { whatsNewData = { updates: [] }; }
  }
  const updates = whatsNewData.updates || [];
  pane.replaceChildren(
    gHead("What's new", 'Shared directly from the PC release log.'),
    el('ul', { className: 'list' }, updates.slice(0, 10).flatMap((u) =>
      (u.items || []).map((it) => el('li', { className: 'item wn' },
        el('div', { className: 'wn-top' },
          el('span', { className: 'wn-title', textContent: it.title }),
          el('span', { className: `wn-kind k-${it.kind}`, textContent: it.kind })),
        el('span', { className: 'wn-date', textContent: `v${u.version} · ${u.date}` }),
        el('p', { className: 'wn-text', textContent: it.text }))))),
  );
}

function renderCurrent() {
  if (activePage === 'home') renderHome();
  else if (activePage === 'memory') renderMemory();
  else if (activePage === 'abilities') renderAbilities();
  else if (activePage === 'model') renderModel();
  else if (activePage === 'appearance') renderAppearance();
  else if (activePage === 'speaking') renderSpeaking();
  else if (activePage === 'listening') renderListening();
  else if (activePage === 'general') renderGeneral();
  else if (activePage === 'secondbrain') renderSecondBrain();
  else if (activePage === 'whatsnew') renderWhatsNew();
}

function buildNav() {
  const makeItems = (closeAfter) => PAGES.map(([id, label]) => el('li', {},
    el('button', {
      className: 'px navi', type: 'button', 'data-page': id, 'aria-current': id === activePage ? 'page' : false,
      on: { click: () => { goPage(id); if (closeAfter) closeDrawer(); } },
    }, label, el('span', { className: 'dot', 'aria-hidden': 'true' }))));
  $('side-list').replaceChildren(...makeItems(false));
  $('drawer-list').replaceChildren(...makeItems(true));
}

function syncNavState() {
  for (const b of document.querySelectorAll('[data-page]')) {
    const on = b.dataset.page === activePage;
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
}

function goPage(id) {
  activePage = id;
  armedKey = null;
  for (const [pid] of PAGES) {
    const p = $(`pane-${pid}`);
    const on = pid === id;
    p.hidden = !on;
    p.classList.toggle('enter', on && !isReduced());
  }
  syncNavState();
  renderCurrent();
}

// ---- Swipeable scroll-snap Navigation Drawer (<dialog>) per Modern Web Guidance ----
const drawer = $('drawer');
const drawerOpenBtn = $('drawer-open');
const drawerScroller = drawer.querySelector('.Drawer-scroller');
const drawerSheet = drawer.querySelector('.Drawer-sheet');

async function openDrawer() {
  if (drawer.open) return;
  drawer.showModal();
  if (!CSS.supports?.('scroll-initial-target', 'nearest')) {
    drawerScroller.scrollTo({ left: drawerScroller.offsetWidth, behavior: 'instant' });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }
  drawerScroller.scrollTo({ left: 0, behavior: 'auto' });
}
function closeDrawer() {
  if (!drawer.open) return;
  drawerScroller.scrollTo({ left: drawerScroller.offsetWidth, behavior: 'auto' });
}
if (!CSS.supports?.('animation-timeline', 'scroll()')) {
  drawerScroller.addEventListener('scroll', () => {
    const ratio = drawerSheet.offsetWidth ? 1 - drawerScroller.scrollLeft / drawerSheet.offsetWidth : 0;
    drawer.style.setProperty('--drawer-backdrop', String(Math.max(0, Math.min(1, ratio))));
  });
}
const drawerThreshold = 1 / Math.max(1, window.innerWidth);
new IntersectionObserver((entries) => {
  const entry = entries.at(-1);
  if (entry.intersectionRatio < drawerThreshold && drawer.open) {
    drawer.close();
    drawerOpenBtn.setAttribute('aria-expanded', 'false');
  } else if (entry.intersectionRatio === 1) {
    drawerOpenBtn.setAttribute('aria-expanded', 'true');
  }
}, { root: drawer, threshold: [drawerThreshold, 1] }).observe(drawerSheet);

drawerOpenBtn.addEventListener('click', openDrawer);
$('dock-menu').addEventListener('click', openDrawer);
$('drawer-close').addEventListener('click', closeDrawer);
drawer.addEventListener('click', (e) => { if (!drawerSheet.contains(e.target)) closeDrawer(); });
drawer.addEventListener('cancel', (e) => { if (e.cancelable) { e.preventDefault(); closeDrawer(); } });

$('head-call').addEventListener('click', () => {
  if (engine.isActive) hangUpCall();
  else startCall();
});

for (const b of document.querySelectorAll('.dock-btn[data-page]')) {
  b.addEventListener('click', () => goPage(b.dataset.page));
}

async function refreshAccStatus() {
  if (!native) return;
  try {
    const [st, sa, di, ni, vi, bi] = await Promise.all([
      Device.accessibilityStatus().catch(() => null),
      Device.systemAccessStatus().catch(() => null),
      Device.deviceInfo().catch(() => null),
      Device.deviceNetwork().catch(() => null),
      Device.deviceVolume({ action: 'get', stream: 'music' }).catch(() => null),
      Device.deviceBrightness({ action: 'get' }).catch(() => null),
    ]);
    if (st) accStatus = { enabled: !!st.enabled, notificationsEnabled: !!st.notificationsEnabled };
    if (sa) sysAccess = sa;
    if (di) devInfo = di;
    if (ni) netInfo = ni;
    if (vi) volInfo = vi;
    if (bi) brightInfo = bi;
    if (activePage === 'abilities' || activePage === 'home') renderCurrent();
  } catch {}
}

function handleLaunchAction(detail) {
  const action = typeof detail === 'string' ? detail : detail?.action;
  const text = typeof detail === 'object' && detail?.text ? String(detail.text).trim() : '';
  if (!action) return;
  if (action === 'live') {
    goPage('home');
    if (text) {
      pendingLiveTexts.push(text);
      addChat('me', text);
      backend.addConvo('live', 'me', text);
      backend.flows.recordStatement(text, 'live');
    }
    setTimeout(() => {
      if (engine.isOpen && text) {
        const queued = pendingLiveTexts.splice(0);
        for (const q of queued) engine.sendLiveText(q);
      } else {
        startCall({ modelOverride: isDuplexModel(data.config.liveModel) && text ? 'gemini-live-1' : null, micOptional: !!text });
      }
    }, 220);
  } else if (action === 'overlay') {
    if (native && sysAccess.overlay) Device.startOverlay().then(() => refreshAccStatus()).catch(() => {});
    else goPage('abilities');
  } else if (action === 'abilities') goPage('abilities');
}
window.addEventListener('jarvis-launch-action', (e) => handleLaunchAction(e?.detail));
window.addEventListener('jarvis-hangup', () => { if (engine.isActive) hangUpCall(); });

document.addEventListener('visibilitychange', () => {
  if (engine.isActive) {
    if (inCtx && inCtx.state !== 'running') inCtx.resume().catch(() => {});
    if (outCtx && outCtx.state !== 'running') outCtx.resume().catch(() => {});
  }
  if (!document.hidden) refreshAccStatus();
});
window.addEventListener('pagehide', () => { if (engine.isActive) hangUpCall(); saveData(data, { native }); });

// Countdown ticker for active timers & cooldown badges (paused DOM churn when hidden or idle).
setInterval(() => {
  const hasTimer = data.timers.some((t) => t.status === 'running');
  if (hasTimer) {
    backend.timers.tick();
    if (!document.hidden) {
      updateTimersStrip();
      if (activePage === 'abilities') renderAbilities();
    }
  }
  if (!document.hidden && data.config.modelCooldowns) {
    let changed = false;
    const now = Date.now();
    for (const [k, v] of Object.entries(data.config.modelCooldowns)) {
      if (Number(v) <= now) { delete data.config.modelCooldowns[k]; changed = true; }
    }
    if (changed) { scheduleSave(); if (activePage === 'home' || activePage === 'model') renderCurrent(); }
  }
}, 1000);

// ---- Reverse PC -> Phone command link (long-poll over HTTPS Funnel with Bearer token) ----
let phonePollRunning = false;
async function execPcPhoneCommand(cmd) {
  const action = String(cmd?.action || '');
  const a = cmd?.args && typeof cmd.args === 'object' ? cmd.args : {};
  switch (action) {
    case 'alarm': return await toolExec.execute('phone_alarm', {
      type: a.type === 'timer' ? 'timer' : 'alarm',
      hour: a.hour,
      minute: a.minute ?? a.minutes ?? 0,
      seconds: a.seconds,
      label: a.label || 'Jarvis',
      skipUi: a.skipUi !== false,
    });
    case 'timer': return await toolExec.execute('timer', a);
    case 'reminder': {
      const act = String(a.action || 'add').toLowerCase();
      if (act === 'list') return await toolExec.execute('list_commitments', { status: a.status || 'open' });
      if (act === 'done' || act === 'dropped') return await toolExec.execute('update_commitment', { id: String(a.id || ''), status: act });
      return await toolExec.execute('remember_commitment', { text: String(a.text || ''), due: a.due, repeat: a.repeat });
    }
    case 'open_app': return await toolExec.execute('phone_open_app', { name: a.name, package: a.package });
    case 'list_apps': return await toolExec.execute('phone_list_apps', {});
    case 'vibrate': {
      const ms = Math.max(40, Math.min(2000, Number(a.ms) || 220));
      try { navigator.vibrate?.(ms); } catch {}
      return `Vibrated phone (${ms}ms).`;
    }
    case 'notify':
    case 'toast': {
      const txt = [a.title, a.message || a.text].filter(Boolean).join(': ') || 'Message from PC Jarvis';
      toast(txt, 4500);
      addChat('jarvis', `[PC] ${txt}`);
      backend.addConvo('pc', 'jarvis', `[PC] ${txt}`);
      try { navigator.vibrate?.(120); } catch {}
      return `Displayed on phone: ${txt}`;
    }
    case 'torch': return await toolExec.execute('phone_torch', { on: a.on !== false });
    case 'battery': return await toolExec.execute('phone_battery', {});
    case 'volume': return await toolExec.execute('phone_volume', a);
    case 'brightness': return await toolExec.execute('phone_brightness', a);
    case 'network': return await toolExec.execute('phone_network', {});
    case 'routine': return await toolExec.execute('phone_routine', { name: String(a.name || 'focus') });
    case 'open_url': return await toolExec.execute('phone_open_url', { url: String(a.url || '') });
    case 'open_settings': return await toolExec.execute('phone_open_settings', { panel: String(a.panel || '') });
    case 'sms_draft': return await toolExec.execute('phone_sms_draft', { to: a.to || '', body: a.body || '' });
    case 'dial': return await toolExec.execute('phone_dial', { number: String(a.number || '') });
    case 'calendar_add': return await toolExec.execute('phone_calendar_add', a);
    case 'share': return await toolExec.execute('phone_share', { text: String(a.text || '') });
    case 'web_search': return await toolExec.execute('phone_web_search', { query: String(a.query || '') });
    case 'notifications': return await toolExec.execute('phone_notifications', {});
    case 'clipboard_get': return await toolExec.execute('phone_clipboard', { action: 'get' });
    case 'clipboard_set': return await toolExec.execute('phone_clipboard', { action: 'set', text: String(a.text || '') });
    case 'read_screen': return await toolExec.execute('phone_read_screen', { structured: a.structured !== false });
    case 'tap_text': return await toolExec.execute('phone_tap_text', a);
    case 'tap_index': return await toolExec.execute('phone_tap_index', a);
    case 'long_press': return await toolExec.execute('phone_long_press', a);
    case 'type': return await toolExec.execute('phone_type', a);
    case 'scroll': return await toolExec.execute('phone_scroll', a);
    case 'swipe': return await toolExec.execute('phone_swipe', a);
    case 'key': return await toolExec.execute('phone_key', a);
    case 'wait_for': return await toolExec.execute('phone_wait_for', a);
    case 'workflow': return await toolExec.execute('phone_workflow', a);
    case 'overlay': return await toolExec.execute('phone_overlay', a);
    case 'current_app': return await toolExec.execute('phone_current_app', {});
    case 'device_info': return await toolExec.execute('phone_device_info', {});
    case 'usage_stats': return await toolExec.execute('phone_usage_stats', a);
    case 'sensors': return await toolExec.execute('phone_sensors', {});
    case 'setting_get': return await toolExec.execute('phone_setting_get', a);
    case 'setting_set': return await toolExec.execute('phone_setting_set', a);
    case 'dumpsys': return await toolExec.execute('phone_dumpsys', a);
    default: throw new Error(`Refused unsupported PC command: ${action}`);
  }
}
async function startPhoneCommandLink() {
  if (phonePollRunning) return;
  phonePollRunning = true;
  while (phonePollRunning) {
    const base = String(data.config.pcBridgeUrl || '').trim().replace(/\/+$/, '');
    const tok = String(pcBridgeToken || '').trim();
    if (!base || !tok) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    const bg = document.hidden && !engine.isActive;
    try {
      const waitMs = bg ? 0 : 12000;
      const res = await fetch(`${base}/phone/poll?waitMs=${waitMs}&phone=Android`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      if (!res.ok) { await new Promise((r) => setTimeout(r, bg ? 15000 : 5000)); continue; }
      const json = await res.json().catch(() => ({}));
      const cmds = Array.isArray(json?.commands) ? json.commands : [];
      for (const cmd of cmds) {
        let ok = true, output = '';
        try { output = String(await execPcPhoneCommand(cmd)); }
        catch (e) { ok = false; output = String(e?.message || e); }
        await fetch(`${base}/phone/result`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: cmd.id, ok, output: output.slice(0, 8000) }),
        }).catch(() => {});
      }
      if (bg && !cmds.length) await new Promise((r) => setTimeout(r, 15000));
    } catch {
      await new Promise((r) => setTimeout(r, bg ? 15000 : 4000));
    }
  }
}

async function boot() {
  try {
    const v = await fetch('./version.json').then((r) => r.json());
    if (v?.version) appVersion = v.version;
  } catch {}
  data = await loadData({ native });
  if (data.conversations.length) {
    chatLines = data.conversations.slice(-40).map((c) => ({ id: c.id, who: c.role, text: c.text, done: true }));
  }
  if (isReduced()) $('frame').classList.add('no-fx');
  buildNav();
  syncHeader();
  goPage('home');
  // Consume shortcut / Assistant launch intent IMMEDIATELY before slow status checks so shortcuts open instantly!
  if (native) {
    try { const la = await Device.consumeLaunchAction(); if (la?.action) handleLaunchAction(la); } catch {}
    if (data.config.backgroundWake) {
      Device.startWakeService({ wakeName: data.config.wakeName || 'Jarvis' }).catch(() => {});
    }
  }
  refreshAccStatus();
  startPhoneCommandLink();
  if (data.config.pcBridgeUrl && pcBridgeToken) {
    toolExec.execute('pc_sync_flows', {}).catch(() => {});
  }
  if (!isReduced()) setTimeout(() => { $('frame').classList.remove('opening'); headerAvatar?.act('wave'); }, 320);
  else $('frame').classList.remove('opening');
}
boot();
