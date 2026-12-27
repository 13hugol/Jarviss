// Pure app-level reusable snippets & clipboard vault: persisted to snippets.json inside Jarvis/Data (protected
// by safety.mjs NO_WRITE). Refuses obvious secrets/keys so plaintext credentials never land in the vault.
import crypto from 'node:crypto';
import { readJson, writeJson } from './store.mjs';

const MAX_SNIPPETS = 200;
const MAX_TEXT = 8000;
const newId = () => `sn${crypto.randomBytes(3).toString('hex')}`;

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

/** Returns true when text looks like a secret, private key, or credential token. */
export const looksSecret = (text) => SECRET_PATTERNS.some((re) => re.test(String(text ?? '')));

const cleanTags = (tags) => {
  const arr = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const t = String(raw ?? '').trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-').slice(0, 32);
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
    if (out.length >= 12) break;
  }
  return out;
};

const previewOf = (text) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > 90 ? one.slice(0, 89) + '…' : one;
};

const wordsOf = (s) => [...new Set(String(s ?? '').toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])];

export function createSnippets({ file = null, onChange = () => {}, now = Date.now } = {}) {
  const items = new Map();

  const load = () => {
    if (!file) return;
    const saved = readJson(file);
    if (!Array.isArray(saved)) return;
    items.clear();
    for (const raw of saved.slice(0, MAX_SNIPPETS)) {
      if (!raw?.id || !raw?.title || typeof raw.text !== 'string') continue;
      items.set(String(raw.id), {
        id: String(raw.id),
        title: String(raw.title).slice(0, 80),
        text: raw.text.slice(0, MAX_TEXT),
        tags: cleanTags(raw.tags),
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
      });
    }
  };
  load();

  const persist = () => {
    if (!file) return;
    writeJson(file, [...items.values()]);
  };
  const notify = () => { try { onChange(list({ limit: 50 })); } catch {} };

  const find = (ref) => {
    const q = String(ref ?? '').trim();
    if (!q) return null;
    if (items.has(q)) return items.get(q);
    const low = q.toLowerCase();
    for (const s of items.values()) if (s.title.toLowerCase() === low) return s;
    for (const s of items.values()) if (s.title.toLowerCase().includes(low)) return s;
    return null;
  };

  function save({ id, title, text, tags = [] } = {}) {
    const cleanTitle = String(title ?? '').trim().slice(0, 80);
    const cleanText = String(text ?? '').trim();
    if (!cleanTitle) throw new Error('A snippet needs a short title.');
    if (!cleanText) throw new Error('A snippet needs text to store.');
    if (cleanText.length > MAX_TEXT) throw new Error(`Snippet text is too long (max ${MAX_TEXT} characters).`);
    if (looksSecret(cleanText) || looksSecret(cleanTitle)) {
      throw new Error('Blocked for safety: that looks like a secret, token, or password, so I will not store it in snippets.');
    }
    const at = now();
    const existing = (id && items.get(id)) || [...items.values()].find((s) => s.title.toLowerCase() === cleanTitle.toLowerCase());
    if (!existing && items.size >= MAX_SNIPPETS) {
      throw new Error(`Snippet vault is full (max ${MAX_SNIPPETS} snippets). Forget one first.`);
    }
    const prev = existing ? { ...existing, tags: [...existing.tags] } : null;
    const entry = {
      id: existing ? existing.id : newId(),
      title: cleanTitle,
      text: cleanText,
      tags: tags && (Array.isArray(tags) ? tags.length : String(tags).trim()) ? cleanTags(tags) : (existing?.tags ?? []),
      createdAt: existing ? existing.createdAt : at,
      updatedAt: at,
    };
    items.set(entry.id, entry);
    persist();
    notify();
    return { entry: { ...entry, tags: [...entry.tags] }, prev };
  }

  function list({ tag = '', limit = 25 } = {}) {
    const want = String(tag ?? '').trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
    return [...items.values()]
      .filter((s) => !want || s.tags.includes(want))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 25)))
      .map((s) => ({ id: s.id, title: s.title, tags: [...s.tags], preview: previewOf(s.text), chars: s.text.length, updatedAt: s.updatedAt }));
  }

  function search(query, { limit = 10 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    const terms = wordsOf(q);
    if (!q) return list({ limit });
    const scored = [];
    for (const s of items.values()) {
      const title = s.title.toLowerCase();
      const tags = s.tags.join(' ');
      const body = s.text.toLowerCase();
      let score = 0;
      if (title === q) score += 20;
      else if (title.includes(q)) score += 10;
      if (tags.includes(q)) score += 6;
      if (body.includes(q)) score += 4;
      for (const w of terms) {
        if (title.includes(w)) score += 4;
        if (tags.includes(w)) score += 3;
        if (body.includes(w)) score += 1;
      }
      if (score > 0) scored.push({ score, s });
    }
    return scored
      .sort((a, b) => b.score - a.score || b.s.updatedAt - a.s.updatedAt)
      .slice(0, Math.max(1, Math.min(30, Number(limit) || 10)))
      .map(({ s }) => ({ id: s.id, title: s.title, tags: [...s.tags], preview: previewOf(s.text), text: s.text, chars: s.text.length }));
  }

  function get(ref) {
    const s = find(ref);
    return s ? { ...s, tags: [...s.tags] } : null;
  }

  function forget(ref) {
    const s = find(ref);
    if (!s) return null;
    const removed = { ...s, tags: [...s.tags] };
    items.delete(s.id);
    persist();
    notify();
    return removed;
  }

  function restore(entry) {
    if (!entry?.id || !entry?.title || typeof entry.text !== 'string') return null;
    if (looksSecret(entry.text) || looksSecret(entry.title)) return null;
    const restored = {
      id: String(entry.id),
      title: String(entry.title).slice(0, 80),
      text: entry.text.slice(0, MAX_TEXT),
      tags: cleanTags(entry.tags),
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : now(),
      updatedAt: now(),
    };
    items.set(restored.id, restored);
    persist();
    notify();
    return { ...restored, tags: [...restored.tags] };
  }

  function summaryText() {
    const all = list({ limit: 12 });
    if (!all.length) return '';
    return all.map((s) => `- ${s.id}: ${s.title}${s.tags.length ? ` [${s.tags.join(', ')}]` : ''}`).join('\n');
  }

  return { save, list, search, get, forget, restore, summaryText };
}
