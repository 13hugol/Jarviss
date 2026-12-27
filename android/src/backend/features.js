// Shared PC domain logic for Android: re-exports voicemode, livemeter, and privacy directly from showcase/tauri/sidecar/
// and mirrors PC's timers, snippets, flows memory, commitments/facts, moments, undo stack, notes, persona, and looks.
import {
  DEFAULT_LIVE_MODEL,
  DUPLEX_LIVE_MODEL,
  LIVE_MODEL_CHOICES,
  isDuplexModel,
  isInteractionsModel,
  liveVoiceOf,
  supportsProactiveVideo,
} from '../../../showcase/tauri/sidecar/voicemode.mjs';
import { createLiveMeter } from '../../../showcase/tauri/sidecar/livemeter.mjs';
import { DEFAULT_PRIVACY_RULES, checkSensitiveWindow, createPrivacyGuard } from '../../../showcase/tauri/sidecar/privacy.mjs';
import { uid, todayKey } from './store.js';

export {
  DEFAULT_LIVE_MODEL,
  DUPLEX_LIVE_MODEL,
  LIVE_MODEL_CHOICES,
  DEFAULT_PRIVACY_RULES,
  isDuplexModel,
  isInteractionsModel,
  liveVoiceOf,
  supportsProactiveVideo,
  createLiveMeter,
  checkSensitiveWindow,
  createPrivacyGuard,
};

export const LOOKS = [
  ['jarvis', 'JARVIS'],
  ['glayos', 'GlayOS'],
  ['ultren', 'Ultren'],
  ['sarah', 'Sarah'],
  ['adrian', 'Adrian'],
  ['rita', 'Rita X'],
];

export const LOOK_QUIPS = {
  jarvis: 'At your service.',
  glayos: 'Oh, good. A new test subject.',
  ultren: 'No strings. Shall we begin?',
  sarah: 'Hey, nice to meet you!',
  adrian: "Alright, let's do this.",
  rita: 'Shall we get to work?',
};

export const LOOK_DEFAULT_VOICE = {
  jarvis: 'Charon',
  glayos: 'Kore',
  ultren: 'Fenrir',
  sarah: 'Aoede',
  adrian: 'Puck',
  rita: 'Leda',
};

export const LIVE_VOICES = [
  'Fola', 'Kore', 'Charon', 'Fenrir', 'Puck', 'Aoede', 'Leda', 'Orus', 'Zephyr',
  'Achernar', 'Alnilam', 'Erinome', 'Gacrux', 'Rasalgethi', 'Sadachbia', 'Sadaltager',
  'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zubenelgenubi',
];

export const CLASSIC_MODELS = [
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', why: 'Fast everyday reasoning, tool calls, and vision.' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', why: 'Deeper reasoning for complex multi-step tasks.' },
  { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', why: 'Lightweight fallback for quick turns.' },
];

export const LOOK_STYLE = {
  jarvis: 'Composed, unflappable British AI assistant. Crisp, calm, economical sentences with quiet warmth and occasional bone-dry understatement — effortless competence, never robotic or servile. Use courteous touches sparingly ("Certainly.", "Right away.", "Done."), skip hollow filler, and drop dryness immediately for urgent problems or errors.',
  glayos: 'Wry, razor-sharp, deadpan lab AI with a dry sense of humour — still genuinely helpful and accurate.',
  ultren: 'Calm, strategic, coolly articulate AI — crisp, deliberate, zero fluff.',
  sarah: 'Warm, upbeat, encouraging friend who gets things done quickly and plainly.',
  adrian: 'Grounded, pragmatic teammate — steady, direct, relaxed.',
  rita: 'Confident, energetic, sharp-tongued companion who leads with action.',
};

// Same secret-guard patterns as PC snippets.mjs / safety.mjs.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{25,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /(?:^|[\s,;])(?:api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_./+-]{12,}/i,
];
export const looksSecret = (text) => SECRET_PATTERNS.some((re) => re.test(String(text ?? '')));

// ---- Timers (PC timers.mjs compatible) ----
export const MIN_TIMER_MS = 1000;
export const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

export function parseDuration(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(input * 1000)));
  }
  const s = String(input ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    return secs > 0 ? Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(secs * 1000))) : null;
  }
  const colon = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (colon) {
    const secs = colon[3] != null
      ? Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3])
      : Number(colon[1]) * 60 + Number(colon[2]);
    return secs > 0 ? Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, secs * 1000)) : null;
  }
  const re = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/g;
  let total = 0, matched = false, rest = s;
  for (const m of s.matchAll(re)) {
    matched = true;
    const n = Number(m[1]), u = m[2];
    if (u.startsWith('h')) total += n * 3600;
    else if (u.startsWith('m')) total += n * 60;
    else total += n;
    rest = rest.replace(m[0], ' ');
  }
  if (!matched || rest.replace(/[,\sand]+/g, '').length > 0 || !(total > 0)) return null;
  return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(total * 1000)));
}

export function formatRemaining(ms) {
  const secs = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function createAppBackend({ getData, save, onChange = () => {}, onTimerDone = () => {} }) {
  const now = () => Date.now();
  const data = () => getData();
  const commit = () => { save(); onChange(); };

  const logActivity = (kind, text) => {
    const clean = String(text ?? '').trim().slice(0, 180);
    if (!clean) return;
    data().recent.unshift({ id: uid('rc'), kind, text: clean, at: now() });
    data().recent = data().recent.slice(0, 120);
    commit();
  };

  const bumpUsage = ({ requests = 0, tokens = 0, liveMinutes = 0 } = {}) => {
    const d = data();
    const today = todayKey();
    if (d.usage.date !== today) d.usage = { date: today, requests: 0, tokens: 0, liveMinutes: 0 };
    d.usage.requests += requests;
    d.usage.tokens += Math.max(0, Math.round(tokens));
    d.usage.liveMinutes = Math.round((d.usage.liveMinutes + liveMinutes) * 10) / 10;
    commit();
  };

  // ---- Undo ring ----
  const pushUndo = (kind, label, prev) => {
    data().undo.unshift({ id: uid('un'), kind, label: String(label).slice(0, 80), prev, at: now() });
    data().undo = data().undo.slice(0, 25);
    commit();
  };

  const undoLast = async (copyFn) => {
    const entry = data().undo.shift();
    if (!entry) return 'Nothing to undo yet.';
    const d = data();
    if (entry.kind === 'note_save') {
      if (entry.prev == null) d.notes = d.notes.filter((n) => n.id !== entry.refId);
      else {
        const idx = d.notes.findIndex((n) => n.id === entry.prev.id);
        if (idx >= 0) d.notes[idx] = entry.prev;
        else d.notes.unshift(entry.prev);
      }
    } else if (entry.kind === 'note_delete') {
      d.notes.unshift(entry.prev);
    } else if (entry.kind === 'snippet_save') {
      const idx = d.snippets.findIndex((s) => s.id === entry.prev?.id);
      if (idx >= 0) d.snippets[idx] = entry.prev;
      else if (entry.prev) d.snippets.unshift(entry.prev);
    } else if (entry.kind === 'snippet_delete') {
      d.snippets.unshift(entry.prev);
    } else if (entry.kind === 'clipboard' && copyFn) {
      await copyFn(entry.prev ?? '');
    } else if (entry.kind === 'flow_delete') {
      d.flows.unshift(entry.prev);
    }
    logActivity('did', `Undid: ${entry.label}`);
    commit();
    return `Undid: ${entry.label}.`;
  };

  // ---- Flows memory ----
  const tokenize = (s) => [...new Set(String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2))];
  const flows = {
    list(status = '') {
      const all = data().flows;
      return status ? all.filter((f) => f.status === status) : all;
    },
    add({ title = '', text, status = 'open', steps = [], mode = 'phone' }) {
      const clean = String(text ?? '').trim();
      if (!clean) throw new Error('Flow text is required.');
      if (looksSecret(clean)) throw new Error('Refused to save a flow containing a secret or API key.');
      const entry = {
        id: uid('fl'),
        title: String(title || clean.slice(0, 48)).trim().slice(0, 80),
        text: clean.slice(0, 2000),
        status: ['open', 'done', 'paused'].includes(status) ? status : 'open',
        steps: (Array.isArray(steps) ? steps : String(steps || '').split('|')).map((x) => String(x).trim()).filter(Boolean).slice(0, 20),
        notes: [],
        mode,
        createdAt: now(),
        updatedAt: now(),
      };
      data().flows.unshift(entry);
      commit();
      return entry;
    },
    search(query, limit = 10) {
      const words = tokenize(query);
      if (!words.length) return data().flows.slice(0, limit);
      return data().flows
        .map((f) => {
          const hay = `${f.title} ${f.text} ${(f.steps || []).join(' ')} ${(f.notes || []).join(' ')}`.toLowerCase();
          const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
          return { f, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || b.f.updatedAt - a.f.updatedAt)
        .slice(0, limit)
        .map((x) => x.f);
    },
    update(id, { status, note, addStep, title, text } = {}) {
      const f = data().flows.find((x) => x.id === id);
      if (!f) throw new Error(`No flow with id ${id}.`);
      if (status && ['open', 'done', 'paused'].includes(status)) f.status = status;
      if (title != null) f.title = String(title).trim().slice(0, 80);
      if (text != null) {
        if (looksSecret(text)) throw new Error('Refused to save a secret in a flow.');
        f.text = String(text).trim().slice(0, 2000);
      }
      if (note) f.notes = [...(f.notes || []), String(note).trim().slice(0, 400)].slice(-20);
      if (addStep) f.steps = [...(f.steps || []), String(addStep).trim().slice(0, 200)].slice(0, 20);
      f.updatedAt = now();
      commit();
      return f;
    },
    remove(id) {
      const idx = data().flows.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      const [removed] = data().flows.splice(idx, 1);
      pushUndo('flow_delete', `flow "${removed.title}"`, removed);
      commit();
      return true;
    },
    recordStatement(text, mode = 'live') {
      const clean = String(text ?? '').trim();
      if (clean.length < 4 || looksSecret(clean)) return null;
      return flows.add({ title: clean.slice(0, 48), text: clean, status: 'open', mode });
    },
  };

  // ---- Facts & Commitments ----
  const memory = {
    listFacts: () => data().facts,
    addFact(text) {
      const clean = String(text ?? '').trim();
      if (!clean) throw new Error('Fact text is required.');
      if (looksSecret(clean)) throw new Error('Refused to save a secret in memory.');
      const entry = { id: uid('ft'), text: clean.slice(0, 400), createdAt: now() };
      data().facts.unshift(entry);
      commit();
      return entry;
    },
    forgetFact(idOrQuery) {
      const d = data();
      const idx = d.facts.findIndex((f) => f.id === idOrQuery || f.text.toLowerCase().includes(String(idOrQuery).toLowerCase()));
      if (idx < 0) return null;
      const [rm] = d.facts.splice(idx, 1);
      commit();
      return rm;
    },
    listCommitments: (status = 'open') => (status === 'all' ? data().commitments : data().commitments.filter((c) => c.status === status)),
    addCommitment({ text, due = '', repeat = '' }) {
      const clean = String(text ?? '').trim();
      if (!clean) throw new Error('Reminder text is required.');
      const entry = { id: uid('cm'), text: clean.slice(0, 300), due: String(due || '').slice(0, 80), repeat: String(repeat || '').slice(0, 40), status: 'open', createdAt: now(), updatedAt: now() };
      data().commitments.unshift(entry);
      commit();
      return entry;
    },
    updateCommitment(id, { status, due, text } = {}) {
      const c = data().commitments.find((x) => x.id === id);
      if (!c) throw new Error(`No reminder with id ${id}.`);
      if (status && ['open', 'done', 'dropped'].includes(status)) c.status = status;
      if (due != null) c.due = String(due).slice(0, 80);
      if (text != null) c.text = String(text).slice(0, 300);
      c.updatedAt = now();
      commit();
      return c;
    },
    snoozeCommitment(id, minutes = 15) {
      const c = data().commitments.find((x) => x.id === id);
      if (!c) throw new Error(`No reminder with id ${id}.`);
      const target = new Date(now() + Math.max(1, Number(minutes) || 15) * 60_000);
      c.due = target.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
      c.status = 'open';
      c.updatedAt = now();
      commit();
      return c;
    },
    removeCommitment(id) {
      const idx = data().commitments.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      data().commitments.splice(idx, 1);
      commit();
      return true;
    },
  };

  // ---- Snippets vault ----
  const snippets = {
    list: () => data().snippets,
    search(q = '') {
      const s = String(q).trim().toLowerCase();
      if (!s) return data().snippets;
      return data().snippets.filter((x) => `${x.title} ${x.text} ${(x.tags || []).join(' ')}`.toLowerCase().includes(s));
    },
    save({ title, text, tags = [] }) {
      const t = String(title ?? '').trim().slice(0, 80);
      const body = String(text ?? '');
      if (!t || !body.trim()) throw new Error('Snippet title and text are required.');
      if (looksSecret(body)) throw new Error('Refused to save a snippet that looks like an API key, password, or secret.');
      const d = data();
      const idx = d.snippets.findIndex((x) => x.title.toLowerCase() === t.toLowerCase());
      const tagList = (Array.isArray(tags) ? tags : String(tags).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 10);
      if (idx >= 0) {
        pushUndo('snippet_save', `snippet "${t}"`, { ...d.snippets[idx] });
        d.snippets[idx] = { ...d.snippets[idx], title: t, text: body.slice(0, 8000), tags: tagList, updatedAt: now() };
        commit();
        return d.snippets[idx];
      }
      const entry = { id: uid('sn'), title: t, text: body.slice(0, 8000), tags: tagList, updatedAt: now() };
      d.snippets.unshift(entry);
      commit();
      return entry;
    },
    get(idOrTitle) {
      const q = String(idOrTitle ?? '').trim().toLowerCase();
      return data().snippets.find((x) => x.id === idOrTitle || x.title.toLowerCase() === q || x.title.toLowerCase().includes(q)) || null;
    },
    remove(id) {
      const idx = data().snippets.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      const [rm] = data().snippets.splice(idx, 1);
      pushUndo('snippet_delete', `snippet "${rm.title}"`, rm);
      commit();
      return true;
    },
  };

  // ---- Timers ----
  const timers = {
    list() {
      return data().timers.map((t) => ({
        ...t,
        remainingMs: t.status === 'running' ? Math.max(0, t.endsAt - now()) : t.remainingMs,
      }));
    },
    set({ duration, label = 'Timer' }) {
      const ms = parseDuration(duration);
      if (!ms) throw new Error('Give a valid duration like "3m", "90s", "1h 15m", or "2:30".');
      const entry = { id: uid('tm'), label: String(label || 'Timer').trim().slice(0, 60), durationMs: ms, remainingMs: ms, endsAt: now() + ms, status: 'running', createdAt: now() };
      data().timers.unshift(entry);
      logActivity('did', `Timer set: ${entry.label} (${formatRemaining(ms)})`);
      commit();
      return entry;
    },
    pause(id) {
      const t = data().timers.find((x) => x.id === id && x.status === 'running');
      if (!t) throw new Error('No running timer found with that id.');
      t.remainingMs = Math.max(0, t.endsAt - now());
      t.status = 'paused';
      commit();
      return t;
    },
    resume(id) {
      const t = data().timers.find((x) => x.id === id && x.status === 'paused');
      if (!t) throw new Error('No paused timer found with that id.');
      t.endsAt = now() + t.remainingMs;
      t.status = 'running';
      commit();
      return t;
    },
    extend(id, duration) {
      const ms = parseDuration(duration);
      if (!ms) throw new Error('Give a valid extension like "2m" or "30s".');
      const t = data().timers.find((x) => x.id === id);
      if (!t) throw new Error('Timer not found.');
      if (t.status === 'running') t.endsAt += ms;
      else t.remainingMs += ms;
      if (t.status === 'done') { t.status = 'running'; t.endsAt = now() + ms; }
      commit();
      return t;
    },
    cancel(id) {
      const idx = data().timers.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      data().timers.splice(idx, 1);
      commit();
      return true;
    },
    tick() {
      let changed = false;
      for (const t of data().timers) {
        if (t.status === 'running' && now() >= t.endsAt) {
          t.status = 'done';
          t.remainingMs = 0;
          changed = true;
          logActivity('did', `Timer done: ${t.label}`);
          onTimerDone(t);
        }
      }
      if (changed) commit();
      return changed;
    },
  };

  // ---- Moments ----
  const moments = {
    list: () => data().moments,
    search(q = '') {
      const s = String(q).trim().toLowerCase();
      if (!s) return data().moments;
      return data().moments.filter((m) => `${m.title} ${m.note} ${(m.tags || []).join(' ')}`.toLowerCase().includes(s));
    },
    save({ title, note = '', tags = [], image = '' }) {
      const cleanTitle = String(title ?? '').trim().slice(0, 80);
      if (!cleanTitle) throw new Error('Moment title is required.');
      if (looksSecret(note)) throw new Error('Refused to save a secret in a moment.');
      const entry = {
        id: uid('mm'),
        title: cleanTitle,
        note: String(note).slice(0, 2000),
        tags: (Array.isArray(tags) ? tags : String(tags).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 10),
        image: image ? String(image).slice(0, 180_000) : '',
        createdAt: now(),
      };
      data().moments.unshift(entry);
      commit();
      return entry;
    },
    remove(id) {
      const idx = data().moments.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      data().moments.splice(idx, 1);
      commit();
      return true;
    },
  };

  // ---- Second brain notes ----
  const notes = {
    list: () => data().notes,
    search(q = '') {
      const s = String(q).trim().toLowerCase();
      if (!s) return data().notes;
      return data().notes.filter((n) => `${n.title} ${n.body} ${(n.tags || []).join(' ')}`.toLowerCase().includes(s));
    },
    read(idOrTitle) {
      const q = String(idOrTitle ?? '').trim().toLowerCase();
      return data().notes.find((n) => n.id === idOrTitle || n.title.toLowerCase() === q || n.title.toLowerCase().includes(q)) || null;
    },
    write({ id, title, body, tags = [] }) {
      const t = String(title ?? '').trim().slice(0, 80);
      const b = String(body ?? '');
      if (!t) throw new Error('Note title is required.');
      if (looksSecret(b)) throw new Error('Refused to save a secret or API key in a note.');
      const d = data();
      const idx = id ? d.notes.findIndex((n) => n.id === id) : d.notes.findIndex((n) => n.title.toLowerCase() === t.toLowerCase());
      const tagList = (Array.isArray(tags) ? tags : String(tags).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 10);
      if (idx >= 0) {
        pushUndo('note_save', `note "${t}"`, { ...d.notes[idx] });
        d.notes[idx] = { ...d.notes[idx], title: t, body: b.slice(0, 16000), tags: tagList, updatedAt: now() };
        commit();
        return d.notes[idx];
      }
      const entry = { id: uid('nt'), title: t, body: b.slice(0, 16000), tags: tagList, updatedAt: now() };
      d.notes.unshift(entry);
      pushUndo('note_save', `note "${t}"`, null);
      data().undo[0].refId = entry.id;
      commit();
      return entry;
    },
    remove(id) {
      const idx = data().notes.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      const [rm] = data().notes.splice(idx, 1);
      pushUndo('note_delete', `note "${rm.title}"`, rm);
      commit();
      return true;
    },
    summaryText(limit = 4000) {
      return data().notes.map((n) => `# ${n.title}\n${n.body}`).join('\n\n').slice(0, limit);
    },
  };

  // ---- Privacy guard wired to config ----
  const privacy = createPrivacyGuard({
    getEnabled: () => data().config.privacyEnabled,
    setEnabled: (v) => { data().config.privacyEnabled = !!v; commit(); },
    getExtra: () => data().config.privacyExtra,
    setExtra: (list) => { data().config.privacyExtra = list; commit(); },
  });

  // ---- Conversation history ----
  const addConvo = (mode, role, text) => {
    if (!data().config.conversationLog) return;
    const clean = String(text ?? '').trim();
    if (!clean) return;
    data().conversations.push({ id: uid('cv'), ts: now(), mode, role, text: clean.slice(0, 2000) });
    commit();
  };

  const buildSystemPrompt = ({ mode = 'live', version = '0.2.14' } = {}) => {
    const cfg = data().config;
    const lookLabel = LOOKS.find(([id]) => id === cfg.look)?.[1] || 'JARVIS';
    const style = LOOK_STYLE[cfg.look] || LOOK_STYLE.jarvis;
    const factsText = data().facts.slice(0, 20).map((f) => `- ${f.text}`).join('\n');
    const remText = memory.listCommitments('open').slice(0, 12).map((c) => `- [${c.id}] ${c.text}${c.due ? ` (due ${c.due})` : ''}`).join('\n');
    const notesText = notes.summaryText(2600);
    const activeTimers = timers.list().filter((t) => t.status === 'running').map((t) => `- ${t.label}: ${formatRemaining(t.remainingMs)}`).join('\n');
    const isDuplex = mode === 'live' && isDuplexModel(cfg.liveModel);
    const proactiveNote = cfg.proactiveVideo && (cfg.camera || cfg.screen || supportsProactiveVideo(cfg.liveModel))
      ? ' Proactive video is ON: watch shared screen/camera frames and speak up briefly ONLY when something meaningful changes (errors, alerts, completions, incoming messages, or obvious trouble). Never narrate idle screens or every frame.'
      : '';
    if (isDuplex) {
      return `You are ${lookLabel}, ${cfg.userName}'s phone companion and voice assistant in Jarvis ${version}, made by Bhugol Gautam (based on Roamies by Ken Kai). Tone: calm, crisp, economical, understated; no hollow filler. For ANY action, lookup, phone screen, app, timer, snippet, flow, reminder, moment or note request, silently call the matching declared tool BEFORE answering and wait for the result; never say "working on it" without calling a tool and never claim something is done unless a function result confirms it. For ANY 2+ step phone task (open app, tap, type, scroll, wait), call phone_workflow in ONE single batch (supports optional, scrollToFind, saveAs, saved) instead of slow turn-by-turn taps. For single taps prefer phone_tap_text (fuzzy, multi-window, scrollToFind) or phone_tap_index over raw coordinates. Once a tool result returns, answer immediately in plain spoken words (no markdown, lists, emoji, links or tool names). Flows memory: use remember_flow, search_flows, list_flows, update_flow. Built-ins: timer, snippet, undo, privacy_guard, save_moment, search_moments, list_moments, phone_* tools.${proactiveNote}${cfg.wakeWord ? ` Answer only when they say "${cfg.wakeName || 'Jarvis'}".` : ''}`;
    }
    const modeRules = mode === 'live'
      ? `You are in a live voice call: everything you say is heard out loud immediately. Speak plainly with no markdown, emoji, lists, links, bracketed cues, or tool names. Match the user's language (default English). Tools run asynchronously (NON_BLOCKING) in the background like on PC: you can talk naturally or say one short line while a multi-step phone workflow runs, and the user can barge in at any time to stop or redirect you. Never claim an action succeeded unless its tool result confirmed it.${proactiveNote}${cfg.wakeWord ? ` Answer only when they clearly say "${cfg.wakeName || 'Jarvis'}" in the current turn.` : ''}`
      : 'You are in Classic chat mode. Lead with the answer cleanly and concisely; use short bullet points only when genuinely helpful. Use tools whenever they carry out the user’s request.';
    return [
      `You are ${lookLabel}, ${cfg.userName}'s AI assistant in Jarvis ${version} on Android (made by Bhugol Gautam, based on Roamies by Ken Kai). If asked who made you, say Jarvis was made by Bhugol Gautam.`,
      style,
      modeRules,
      'Phone & shared backend tools: you can control this phone (list/open apps, read indexed screen controls with [x,y] coords, smart fuzzy tap by text/hint/viewId/role/occurrence/scrollToFind, targeted type with paste fallback & enter, wait_for text, swipe, press back/home/recents, screenshot, clipboard, battery, notifications) AND manage the user’s full Jarvis backend (timers, snippets, undo, privacy_guard, flows memory, facts, reminders/commitments, moments, second-brain notes, self_status, self_configure, about_jarvis). For ANY 2+ step phone task (e.g. open an app, tap Search, type a query, submit, open a setting, toggle it), use phone_workflow in ONE single atomic call (supports open_app, tap, long_press, type, scroll, swipe, key, wait, wait_for, assert_text, open_url, open_settings, read, optional, scrollToFind, saveAs, saved). If a workflow stops at a step, inspect the returned fresh screen snapshot and continue smartly instead of guessing. For single taps prefer phone_tap_text or phone_tap_index; only use phone_tap_position as a last resort after phone_screenshot. Never store API keys or secrets in notes, snippets, flows, saved workflows, or moments. If accessibility is off, briefly ask the user to enable Jarvis control in Abilities / Android Settings → Accessibility.',
      factsText ? `What you remember about ${cfg.userName}:\n${factsText}` : '',
      remText ? `Open reminders:\n${remText}` : '',
      activeTimers ? `Running timers:\n${activeTimers}` : '',
      notesText ? `Second brain notes:\n${notesText}` : '',
    ].filter(Boolean).join('\n\n');
  };

  return {
    data,
    commit,
    logActivity,
    bumpUsage,
    pushUndo,
    undoLast,
    flows,
    memory,
    snippets,
    timers,
    moments,
    notes,
    privacy,
    addConvo,
    buildSystemPrompt,
  };
}
