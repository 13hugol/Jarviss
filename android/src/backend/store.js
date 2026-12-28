// Persistent on-phone storage backing settings, memory, flows, reminders, snippets, timers, moments, notes, undo and logs.
// Uses Capacitor Filesystem (Directory.Data) on Android and localStorage fallback in desktop Chrome.
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';

export const DATA_FILE = 'jarvis-data.json';
export const LEGACY_NOTES_FILE = 'jarvis-notes.txt';
export const LEGACY_KEY_STORAGE = 'jarvis-phone-key';
const LS_DATA_KEY = 'jarvis-android-data-v2';

export const DEFAULT_CONFIG = {
  userName: 'Bhugol',
  look: 'jarvis',
  size: 'default',
  voiceMode: 'live',          // Live-only (no Classic fallback)
  liveModel: 'gemini-4-live', // 'gemini-4-live' | 'gemini-live-1' | 'gemini-live-duplex-1' | 'gemini-4-live-translate'
  liveVoice: 'Kore',
  voiceId: '',                // optional replicated voice_... / voicekey_...
  liveThinking: 'minimal',    // 'minimal' | 'low' | 'medium' | 'high'
  speechLang: 'auto',
  targetLang: 'es',
  camera: false,
  screen: false,
  proactiveVideo: false,
  audioMode: 'comm',          // 'comm' = exact Google Gemini Live hardware AEC | 'assistant' = non-call MODE_NORMAL
  wakeWord: false,
  backgroundWake: false,
  wakeName: 'Jarvis',
  noiseGate: 0,               // 0–100 (0 = off, let Gemini's neural VAD detect speech like Google Assistant)
  bargeIn: true,              // Headset: full-duplex; Loudspeaker: adaptive echo-gated cut-in (no Call Mode)
  keepAwake: true,
  privacyEnabled: true,
  privacyExtra: [],
  rememberKey: false,
  conversationLog: true,
  reducedEffects: false,
  batterySaver: true,
  autoSwitchModel: true,
  modelCooldowns: {},
  pcBridgeUrl: '',
};

export const emptyData = () => ({
  version: 2,
  config: { ...DEFAULT_CONFIG },
  flows: [],        // { id, title, text, status, steps, notes, mode, createdAt, updatedAt }
  facts: [],        // { id, text, createdAt }
  commitments: [],  // { id, text, due, status, repeat, createdAt, updatedAt }
  snippets: [],     // { id, title, text, tags, updatedAt }
  timers: [],       // { id, label, durationMs, remainingMs, endsAt, status, createdAt }
  moments: [],      // { id, title, note, tags, image, createdAt }
  notes: [],        // { id, title, body, tags, updatedAt }
  recent: [],       // { id, kind, text, at }
  undo: [],         // { id, kind, label, prev, at }
  conversations: [],// { id, ts, mode, role, text }
  usage: { date: todayKey(), requests: 0, tokens: 0, liveMinutes: 0 },
});

export function todayKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export const uid = (prefix = 'id') => `${prefix}${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;

export const safeStorage = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  remove(k) { try { localStorage.removeItem(k); } catch {} },
};

function mergeData(raw) {
  const base = emptyData();
  if (!raw || typeof raw !== 'object') return base;
  const cfg = { ...DEFAULT_CONFIG, ...(raw.config && typeof raw.config === 'object' ? raw.config : {}) };
  // Never keep a stale 3.8 model id or Classic voice mode (app is Live-only).
  if (cfg.liveModel === 'gemini-3.8-live') cfg.liveModel = 'gemini-4-live';
  cfg.voiceMode = 'live';
  if (cfg.audioMode !== 'assistant') cfg.audioMode = 'comm';
  // Prune expired rate-limit cooldown entries on load.
  const now = Date.now();
  const cleanCd = {};
  if (cfg.modelCooldowns && typeof cfg.modelCooldowns === 'object') {
    for (const [k, v] of Object.entries(cfg.modelCooldowns)) {
      const ts = Number(v);
      if (Number.isFinite(ts) && ts > now) cleanCd[k] = ts;
    }
  }
  cfg.modelCooldowns = cleanCd;
  const usage = raw.usage && raw.usage.date === todayKey()
    ? { date: todayKey(), requests: Number(raw.usage.requests) || 0, tokens: Number(raw.usage.tokens) || 0, liveMinutes: Number(raw.usage.liveMinutes) || 0 }
    : base.usage;
  return {
    ...base,
    config: cfg,
    flows: Array.isArray(raw.flows) ? raw.flows : [],
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    commitments: Array.isArray(raw.commitments) ? raw.commitments : [],
    snippets: Array.isArray(raw.snippets) ? raw.snippets : [],
    timers: Array.isArray(raw.timers) ? raw.timers : [],
    moments: Array.isArray(raw.moments) ? raw.moments : [],
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    recent: Array.isArray(raw.recent) ? raw.recent : [],
    undo: Array.isArray(raw.undo) ? raw.undo : [],
    conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
    usage,
  };
}

export async function loadData({ native = false } = {}) {
  let raw = null;
  if (native) {
    try {
      const r = await Filesystem.readFile({ path: DATA_FILE, directory: Directory.Data, encoding: Encoding.UTF8 });
      if (typeof r.data === 'string' && r.data.trim()) raw = JSON.parse(r.data);
    } catch {}
  }
  if (!raw) {
    const s = safeStorage.get(LS_DATA_KEY);
    if (s) { try { raw = JSON.parse(s); } catch {} }
  }
  const data = mergeData(raw);

  // One-time import from legacy Android jarvis-notes.txt if Second brain notes are empty.
  if (!data.notes.length && native) {
    try {
      const legacy = await Filesystem.readFile({ path: LEGACY_NOTES_FILE, directory: Directory.Data, encoding: Encoding.UTF8 });
      const text = typeof legacy.data === 'string' ? legacy.data.trim() : '';
      if (text) {
        data.notes.push({ id: uid('nt'), title: 'Phone notes', body: text, tags: ['imported'], updatedAt: Date.now() });
      }
    } catch {}
  }
  return data;
}

export async function saveData(data, { native = false } = {}) {
  // Trim bounded rings so phone storage stays lean.
  data.recent = data.recent.slice(0, 120);
  data.undo = data.undo.slice(0, 25);
  data.conversations = data.conversations.slice(-250);
  data.flows = data.flows.slice(0, 300);
  data.snippets = data.snippets.slice(0, 200);
  data.moments = data.moments.slice(0, 120);
  data.notes = data.notes.slice(0, 200);
  const text = JSON.stringify(data);
  safeStorage.set(LS_DATA_KEY, text);
  if (native) {
    try {
      await Filesystem.writeFile({ path: DATA_FILE, data: text, directory: Directory.Data, encoding: Encoding.UTF8 });
    } catch {}
  }
}

export function exportBundle(data) {
  return JSON.stringify({ exportedAt: new Date().toISOString(), app: 'jarvis-android', data }, null, 2);
}

export function importBundle(text) {
  const parsed = JSON.parse(String(text || ''));
  return mergeData(parsed?.data ?? parsed);
}
