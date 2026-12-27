// Pure app-level countdown timers: persisted to timers.json, independent of reminders/commitments so short
// timers ("4 minutes for tea") pause, resume, extend, and cancel cleanly across Classic, Live, and Duplex.
import crypto from 'node:crypto';
import { readJson, writeJson } from './store.mjs';

export const MIN_TIMER_MS = 1000;
export const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
const MAX_TIMERS = 30;
const newId = () => `tm${crypto.randomBytes(3).toString('hex')}`;

/** Parse "5m", "90s", "1h 15m", "2:30", "1:02:03", or plain seconds into milliseconds (or null). */
export function parseDuration(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(input * 1000)));
  }
  const s = String(input ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const secs = Number(s);
    if (!(secs > 0)) return null;
    return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(secs * 1000)));
  }
  const colon = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (colon) {
    const secs = colon[3] != null
      ? Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3])
      : Number(colon[1]) * 60 + Number(colon[2]);
    if (!(secs > 0)) return null;
    return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, secs * 1000));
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
  if (!matched || rest.replace(/\band\b|,|\s+/g, '').length > 0 || !(total > 0)) return null;
  return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Math.round(total * 1000)));
}

/** Human-readable remaining duration ("4m 30s", "45s", "1h 05m"). */
export function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

export function createTimers({ file = null, onFire = () => {}, onChange = () => {}, now = Date.now, tickMs = 1000 } = {}) {
  const items = new Map();
  let ticker = null;

  const persist = () => {
    if (!file) return;
    writeJson(file, [...items.values()]);
  };
  const snapshot = (t) => {
    const remainingMs = t.status === 'running' ? Math.max(0, t.endsAt - now()) : Math.max(0, t.remainingMs);
    return { ...t, remainingMs };
  };
  const notify = () => {
    try { onChange(list()); } catch {}
  };
  const find = (ref) => {
    const q = String(ref ?? '').trim();
    if (!q) return null;
    if (items.has(q)) return items.get(q);
    const low = q.toLowerCase();
    for (const t of items.values()) {
      if (t.label && t.label.toLowerCase() === low) return t;
    }
    for (const t of items.values()) {
      if (t.label && t.label.toLowerCase().includes(low)) return t;
    }
    return null;
  };
  const list = () => [...items.values()]
    .map(snapshot)
    .sort((a, b) => (a.status === 'paused' ? 1 : 0) - (b.status === 'paused' ? 1 : 0) || a.remainingMs - b.remainingMs);

  function tick() {
    const at = now();
    const fired = [];
    for (const [id, t] of items) {
      if (t.status === 'running' && t.endsAt <= at) {
        items.delete(id);
        fired.push({ ...t, remainingMs: 0, status: 'done' });
      }
    }
    if (fired.length) {
      persist();
      notify();
      for (const t of fired) {
        try { onFire(t); } catch {}
      }
    }
  }

  function start() {
    if (file) {
      const saved = readJson(file);
      if (Array.isArray(saved)) {
        for (const raw of saved.slice(0, MAX_TIMERS)) {
          if (!raw?.id || !Number.isFinite(raw.totalMs) || raw.totalMs <= 0) continue;
          items.set(raw.id, {
            id: String(raw.id),
            label: String(raw.label ?? '').slice(0, 80),
            totalMs: raw.totalMs,
            remainingMs: Number.isFinite(raw.remainingMs) ? Math.max(0, raw.remainingMs) : raw.totalMs,
            endsAt: Number.isFinite(raw.endsAt) ? raw.endsAt : null,
            status: raw.status === 'paused' ? 'paused' : 'running',
            createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
          });
        }
      }
    }
    if (!ticker && tickMs > 0) {
      ticker = setInterval(tick, tickMs);
      ticker.unref?.();
    }
    tick();
  }

  function stop() {
    if (ticker) clearInterval(ticker);
    ticker = null;
  }

  function set({ duration, seconds, label = '' } = {}) {
    const ms = duration !== undefined ? parseDuration(duration) : parseDuration(seconds);
    if (!ms) throw new Error('Give a positive duration such as "5m", "90s", "1h 15m", or seconds.');
    if (items.size >= MAX_TIMERS) throw new Error(`At most ${MAX_TIMERS} active timers can run at once.`);
    const at = now();
    const entry = {
      id: newId(),
      label: String(label ?? '').trim().slice(0, 80),
      totalMs: ms,
      remainingMs: ms,
      endsAt: at + ms,
      status: 'running',
      createdAt: at,
    };
    items.set(entry.id, entry);
    persist();
    notify();
    return snapshot(entry);
  }

  function pause(ref) {
    const t = ref ? find(ref) : list().find((x) => x.status === 'running');
    if (!t) throw new Error(ref ? `No timer matching "${ref}".` : 'No running timer to pause.');
    if (t.status === 'paused') return snapshot(t);
    t.remainingMs = Math.max(0, t.endsAt - now());
    t.endsAt = null;
    t.status = 'paused';
    persist();
    notify();
    return snapshot(t);
  }

  function resume(ref) {
    const t = ref ? find(ref) : list().find((x) => x.status === 'paused');
    if (!t) throw new Error(ref ? `No timer matching "${ref}".` : 'No paused timer to resume.');
    if (t.status === 'running') return snapshot(t);
    t.endsAt = now() + Math.max(MIN_TIMER_MS, t.remainingMs);
    t.status = 'running';
    persist();
    notify();
    return snapshot(t);
  }

  function extend(ref, { duration, seconds } = {}) {
    const ms = duration !== undefined ? parseDuration(duration) : parseDuration(seconds);
    if (!ms) throw new Error('Give an extension duration such as "2m" or seconds.');
    const t = ref ? find(ref) : list()[0];
    if (!t) throw new Error(ref ? `No timer matching "${ref}".` : 'No active timer to extend.');
    if (t.status === 'running') {
      const rem = Math.max(0, t.endsAt - now());
      const next = Math.min(MAX_TIMER_MS, rem + ms);
      t.endsAt = now() + next;
      t.remainingMs = next;
    } else {
      t.remainingMs = Math.min(MAX_TIMER_MS, t.remainingMs + ms);
    }
    t.totalMs = Math.min(MAX_TIMER_MS, Math.max(t.totalMs, t.remainingMs));
    persist();
    notify();
    return snapshot(t);
  }

  function cancel(ref) {
    const t = ref ? find(ref) : list()[0];
    if (!t) throw new Error(ref ? `No timer matching "${ref}".` : 'No active timer to cancel.');
    const removed = snapshot(t);
    items.delete(t.id);
    persist();
    notify();
    return removed;
  }

  function restore(entry) {
    if (!entry?.id) return null;
    const rem = Math.max(MIN_TIMER_MS, Number(entry.remainingMs || entry.totalMs || 1000));
    const status = entry.status === 'paused' ? 'paused' : 'running';
    const next = {
      id: String(entry.id),
      label: String(entry.label ?? '').slice(0, 80),
      totalMs: Math.max(rem, Number(entry.totalMs || rem)),
      remainingMs: rem,
      endsAt: status === 'running' ? now() + rem : null,
      status,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : now(),
    };
    items.set(next.id, next);
    persist();
    notify();
    return snapshot(next);
  }

  function summaryText() {
    const all = list();
    if (!all.length) return '';
    return all.slice(0, 8).map((t) => `- ${t.id}: ${t.label || 'Timer'} (${formatRemaining(t.remainingMs)}${t.status === 'paused' ? ', paused' : ' left'})`).join('\n');
  }

  return { start, stop, tick, set, list, pause, resume, extend, cancel, restore, find, summaryText };
}
